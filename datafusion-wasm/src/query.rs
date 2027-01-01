use super::{memory_table, simulation::Capture};
use datafusion::{
    DATAFUSION_VERSION,
    arrow::{
        array::Array,
        datatypes::Schema,
        util::display::{ArrayFormatter, FormatOptions, array_value_to_string},
    },
    common::{DataFusionError, Result, plan_err},
    execution::{
        SessionStateBuilder,
        context::SQLOptions,
        disk_manager::{DiskManagerBuilder, DiskManagerMode},
        runtime_env::RuntimeEnvBuilder,
    },
    logical_expr::LogicalPlan,
    physical_plan::{displayable, execute_stream},
    prelude::{DataFrame, SessionConfig, SessionContext},
};
use futures::TryStreamExt;
use serde_json::{Value, json};
use std::{
    fmt,
    sync::{Arc, LazyLock},
};

// Local teaching limits, not DataFusion defaults. The pool only covers
// tracked reservations; wall time and total WASM heap need worker isolation.
const POOL_BYTES: usize = 128 * 1024 * 1024;
const PREVIEW_BYTES: usize = 1024 * 1024;

/// Execute one JSON query request against trusted inline table JSON.
/// Returns a JSON response with either the requested output or diagnostics.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn query_sql(request: &str, tables: &str) -> String {
    let tables: Value = serde_json::from_str(tables).unwrap_or(Value::Null);
    query(request, Input::Inline(tables))
}

/// Execute against host-registered Arrow files, passed separately from SQL.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn query_arrow(request: &str, descriptor: &str, bytes: &[u8]) -> String {
    let descriptor = serde_json::from_str(descriptor).unwrap_or(Value::Null);
    query(request, Input::Arrow(descriptor, bytes))
}

enum Input<'a> {
    Inline(Value),
    Arrow(Value, &'a [u8]),
}

fn query(request: &str, input: Input<'_>) -> String {
    let request: Value = serde_json::from_str(request).unwrap_or(Value::Null);
    let outcome = tokio::runtime::Builder::new_current_thread()
        .build()
        .map_err(DataFusionError::IoError)
        .and_then(|runtime| runtime.block_on(execute(&request, input)));
    let mut response = match outcome {
        Ok(mut payload) => {
            payload["status"] = json!("ok");
            payload["diagnostics"] = json!([]);
            payload
        }
        Err(error) => json!({"status": "error", "diagnostics": [error.to_string()]}),
    };
    response["version"] = json!(1);
    response["engineVersion"] = json!(DATAFUSION_VERSION);
    response["request"] = request;
    response.to_string()
}

fn integer(input: &Value, name: &str, min: u64, max: u64) -> Result<usize> {
    match input[name].as_u64() {
        Some(n) if (min..=max).contains(&n) => Ok(n as usize),
        _ => plan_err!("{name} must be an integer from {min} to {max}"),
    }
}

static BUILTINS: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../src/datasets/builtins.json"))
        .expect("built-in registry")
});

fn register_inline(
    ctx: &SessionContext,
    dataset: &Value,
    tables: &Value,
    range: bool,
    capture: Option<&Capture>,
) -> Result<()> {
    let Some(spec) = BUILTINS.as_object().unwrap().values().find(|spec| {
        spec["dataset"]["id"] == dataset["id"] && spec["dataset"]["version"] == dataset["version"]
    }) else {
        return plan_err!("Unsupported dataset or version");
    };
    if range && spec["rangeLayout"] != "bike" {
        return plan_err!("Range layout is not supported by this dataset");
    }
    let names = spec["tables"].as_array().unwrap();
    if tables.as_object().map(|t| t.len()) != Some(names.len())
        || !names
            .iter()
            .all(|name| tables[name.as_str().unwrap()].is_object())
    {
        return plan_err!(
            "Expected exactly the {} tables: {}",
            dataset["id"],
            spec["tables"]
        );
    }
    for name in names {
        let name = name.as_str().unwrap();
        let table = memory_table(name, &tables[name])?;
        if range && matches!(name, "rides" | "stations") {
            let provider = super::bike_range::BikeRange::new(table, name == "rides")?;
            if let Some(capture) = capture {
                capture.register(name, provider.table.clone());
            }
            ctx.register_table(name, Arc::new(provider))?;
        } else {
            let table = Arc::new(table);
            if let Some(capture) = capture {
                capture.register(name, table.clone());
            }
            ctx.register_table(name, table)?;
        }
    }
    Ok(())
}

async fn execute(request: &Value, input: Input<'_>) -> Result<Value> {
    if request["version"] != 1 {
        return plan_err!("Unsupported query request version; expected 1");
    }
    if request["id"].as_str().is_none_or(|id| id.trim().is_empty()) {
        return plan_err!("A nonempty request id is required");
    }
    let Some(sql) = request["sql"].as_str() else {
        return plan_err!("sql must be a string");
    };
    let settings = &request["settings"];
    let range = match settings.get("rangeLayout") {
        None | Some(Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => return plan_err!("rangeLayout must be a boolean"),
    };
    let preview_rows = integer(request, "previewRows", 0, 10_000)?;
    let mut config = SessionConfig::new()
        .with_target_partitions(integer(settings, "targetPartitions", 1, 64)?)
        .with_batch_size(integer(settings, "batchSize", 1, 65_536)?)
        .with_information_schema(true);
    if let Some(overrides) = settings.get("optimizer") {
        super::optimizer::apply(&mut config, overrides)?;
    }
    let runtime = RuntimeEnvBuilder::new()
        .with_memory_limit(POOL_BYTES, 1.0)
        .with_disk_manager_builder(
            DiskManagerBuilder::default().with_mode(DiskManagerMode::Disabled),
        )
        .build_arc()?;
    let dataset = &request["dataset"];
    let action = request["action"].as_str();
    let requested = request.get("simulationInputs").is_some();
    let version = request["simulationInputs"]["version"].as_u64().unwrap_or(0);
    let capture = (requested
        && matches!(
            (version, action),
            (1 | 2, Some("explain" | "analyze")) | (2, Some("run"))
        )
        && BUILTINS.as_object().unwrap().values().any(|spec| {
            &spec["dataset"] == dataset
                && spec["simulationInputs"]
                    .as_u64()
                    .is_some_and(|min| version >= min)
        })
        && matches!(input, Input::Inline(_)))
    .then(|| Arc::new(Capture::new(version == 2)));
    // Run owns the executable plan directly; only Explain/Analyze need the optimizer hook.
    let ctx = if let Some(observer) = capture.as_ref().filter(|_| action != Some("run")) {
        SessionContext::new_with_state(
            SessionStateBuilder::new()
                .with_config(config)
                .with_runtime_env(runtime)
                .with_default_features()
                .with_physical_optimizer_rule(observer.clone())
                .build(),
        )
    } else {
        SessionContext::new_with_config_rt(config, runtime)
    };
    match input {
        Input::Inline(tables) => {
            register_inline(&ctx, dataset, &tables, range, capture.as_deref())?
        }
        Input::Arrow(descriptor, bytes) => {
            if range {
                return plan_err!("Arrow files do not declare a range layout");
            }
            if ["id", "version"].iter().any(|&key| {
                dataset[key].as_str().is_none_or(|s| s.trim().is_empty())
                    || dataset[key] != descriptor["dataset"][key]
            }) || BUILTINS
                .as_object()
                .unwrap()
                .values()
                .any(|spec| spec["dataset"]["id"] == dataset["id"])
            {
                return plan_err!("Invalid or reserved Arrow dataset reference");
            }
            super::arrow_input::register(&ctx, &descriptor["tables"], bytes)?;
        }
    }

    // DataFusion parses exactly one statement and verifies the logical plan
    // before executing any commands. Catalog SHOW/DESCRIBE are read-only.
    let options = SQLOptions::new()
        .with_allow_ddl(false)
        .with_allow_dml(false)
        .with_allow_statements(false);
    let frame = ctx.sql_with_options(sql, options).await?;
    if matches!(
        frame.logical_plan(),
        LogicalPlan::Explain(_) | LogicalPlan::Analyze(_)
    ) {
        return plan_err!("Remove EXPLAIN or EXPLAIN ANALYZE and select the corresponding action");
    }
    let mut payload = match action {
        Some("run") => run(frame, &ctx, preview_rows, capture.as_deref()).await,
        Some("explain") => explain(frame, false).await,
        Some("analyze") => explain(frame, true).await,
        _ => plan_err!("Expected run, explain or analyze"),
    }?;
    if requested {
        payload["simulationInputs"] = match capture {
            Some(observer) => observer.finish(&mut payload, ctx.state().config(), range),
            None => super::simulation::unavailable(
                "UNSUPPORTED_REQUEST",
                "This simulation version, dataset or action is unsupported. Use v2 for Run, Explain or Analyze on a supported built-in dataset.",
            ),
        };
        if version == 2 {
            payload["simulationInputs"]["version"] = json!(2);
        }
    }
    Ok(payload)
}

// Keep even a single oversized Arrow value from allocating an unbounded
// preview string. The final check below also accounts for JSON escaping.
struct Cell {
    text: String,
    remaining: usize,
    overflow: bool,
}

impl fmt::Write for Cell {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        if s.len() > self.remaining {
            self.overflow = true;
            return Err(fmt::Error);
        }
        self.remaining -= s.len();
        self.text.push_str(s);
        Ok(())
    }
}

pub(super) fn schema_fields(schema: &Schema) -> Value {
    schema
        .fields()
        .iter()
        .map(|field| {
            json!({
                "name": field.name(),
                "type": field.data_type().to_string(),
                "nullable": field.is_nullable(),
            })
        })
        .collect()
}

async fn run(
    frame: DataFrame,
    ctx: &SessionContext,
    limit: usize,
    capture: Option<&Capture>,
) -> Result<Value> {
    let plan = frame.create_physical_plan().await?;
    let physical = displayable(plan.as_ref()).indent(false).to_string();
    let fields = schema_fields(&plan.schema());
    if let Some(capture) = capture {
        // Bind the exact tree passed to execute_stream before it consumes the plan.
        capture.observe(plan.as_ref(), physical.clone());
    }

    // execute_stream drains all root partitions. Never rewrite the query
    // with LIMIT, nor retain batches after the preview is full.
    let mut stream = execute_stream(plan, ctx.task_ctx())?;
    let mut total = 0_u64;
    let mut rows = Vec::new();
    let mut remaining = PREVIEW_BYTES - 2; // JSON array brackets
    let options = FormatOptions::default();
    while let Some(batch) = stream.try_next().await? {
        total += batch.num_rows() as u64;
        if rows.len() == limit || remaining == 0 {
            continue;
        }
        let columns = batch
            .columns()
            .iter()
            .map(|column| {
                // NullArray has no physical null bitmap. Use logical validity
                // for untyped SQL NULL and for encoded arrays.
                ArrayFormatter::try_new(column.as_ref(), &options)
                    .map(|formatter| (column.logical_nulls(), formatter))
            })
            .collect::<std::result::Result<Vec<_>, _>>()?;
        'preview: for index in 0..batch.num_rows().min(limit - rows.len()) {
            let mut row = Vec::with_capacity(columns.len());
            let mut available = remaining;
            for (nulls, formatter) in &columns {
                if nulls.as_ref().is_some_and(|n| n.is_null(index)) {
                    row.push(Value::Null);
                    continue;
                }
                let mut cell = Cell {
                    text: String::new(),
                    remaining: available,
                    overflow: false,
                };
                let formatted = formatter.value(index).write(&mut cell);
                if cell.overflow {
                    remaining = 0;
                    break 'preview;
                }
                formatted?;
                available = cell.remaining;
                row.push(Value::String(cell.text));
            }
            // Charge escaped JSON bytes, and stop at the first row that
            // won't fit so a preview is always a prefix of the result.
            let row = Value::Array(row);
            let bytes = row.to_string().len() + usize::from(!rows.is_empty());
            if bytes > remaining {
                remaining = 0;
                break;
            }
            remaining -= bytes;
            rows.push(row);
        }
    }
    Ok(json!({
        "physicalPlan": physical,
        "result": {
            "fields": fields,
            "rows": rows,
            "totalRows": total,
            "truncated": total > rows.len() as u64,
        }
    }))
}

async fn explain(frame: DataFrame, analyze: bool) -> Result<Value> {
    // Only collect DataFusion's plan rows, never the underlying query rows.
    let batches = frame.explain(false, analyze)?.collect().await?;
    let mut payload = json!({});
    for batch in batches {
        for index in 0..batch.num_rows() {
            let kind = array_value_to_string(batch.column(0), index)?;
            let text = array_value_to_string(batch.column(1), index)?;
            match kind.as_str() {
                "logical_plan" => payload["logicalPlan"] = Value::String(text),
                "physical_plan" => payload["physicalPlan"] = Value::String(text),
                "Plan with Metrics" => payload["measuredPlan"] = Value::String(text),
                "physical_plan_error" => return plan_err!("{text}"),
                _ => (),
            }
        }
    }
    let complete = if analyze {
        payload["measuredPlan"].is_string()
    } else {
        payload["logicalPlan"].is_string() && payload["physicalPlan"].is_string()
    };
    if !complete {
        return plan_err!("DataFusion did not return the requested plan");
    }
    Ok(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scan_returns_slices_not_repacked_or_reassigned_batches() -> Result<()> {
        use datafusion::arrow::array::Int32Array;
        use datafusion_datasource::source::DataSourceExec;

        tokio::runtime::Builder::new_current_thread()
            .build()?
            .block_on(async {
                let config = SessionConfig::new()
                    .with_target_partitions(2)
                    .with_batch_size(2);
                let ctx = SessionContext::new_with_config(config);
                let orders = memory_table(
                    "orders",
                    &json!({
                        "columns":[{"name":"id","type":"int32","nullable":false}],
                        "batches":[
                            [{"id":101},{"id":102},{"id":103}],
                            [{"id":104},{"id":105},{"id":106}],
                            [{"id":107},{"id":108}]
                        ]
                    }),
                )?;
                ctx.register_table("orders", Arc::new(orders))?;
                let scan = ctx
                    .sql("SELECT id FROM orders")
                    .await?
                    .create_physical_plan()
                    .await?;
                assert!(scan.downcast_ref::<DataSourceExec>().is_some());
                let mut returns = vec![];
                for p in 0..scan.properties().output_partitioning().partition_count() {
                    let mut batches = vec![];
                    let mut stream = scan.execute(p, ctx.task_ctx())?;
                    while let Some(batch) = stream.try_next().await? {
                        let ids = batch
                            .column(0)
                            .as_any()
                            .downcast_ref::<Int32Array>()
                            .unwrap();
                        batches.push(ids.values().to_vec());
                    }
                    returns.push(batches);
                }
                assert_eq!(
                    returns,
                    vec![
                        vec![vec![101, 102], vec![103], vec![104, 105], vec![106]],
                        vec![vec![107, 108]]
                    ]
                );
                Ok(())
            })
    }

    #[test]
    fn drains_all_scan_partitions_with_a_bounded_positional_preview() -> Result<()> {
        let ctx = SessionContext::new();
        let table = memory_table(
            "t",
            &json!({
                "columns": [{"name": "id", "type": "int32"}],
                "partitions": [[[{"id": 1}]], [[{"id": 2}]]]
            }),
        )?;
        ctx.register_table("t", Arc::new(table))?;
        tokio::runtime::Builder::new_current_thread()
            .build()?
            .block_on(async {
                let frame = ctx
                    .sql("SELECT id, NULL AS missing, '' AS blank FROM t")
                    .await?;
                let full = run(frame.clone(), &ctx, 2, None).await?;
                let mut rows = full["result"]["rows"].as_array().unwrap().clone();
                rows.sort_by_key(|row| row[0].to_string());
                assert_eq!(rows, [json!(["1", null, ""]), json!(["2", null, ""])]);
                let limited = run(frame, &ctx, 1, None).await?;
                assert_eq!(limited["physicalPlan"], full["physicalPlan"]);
                assert_eq!(limited["result"]["rows"].as_array().unwrap().len(), 1);
                assert_eq!(limited["result"]["totalRows"], 2);
                assert_eq!(limited["result"]["truncated"], true);
                Ok(())
            })
    }
}
