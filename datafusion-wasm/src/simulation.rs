//! Observe Run's execution plan directly or Explain/Analyze's final optimizer output.
//! Never execute, replace, or retain a plan.
use datafusion::{
    arrow::record_batch::RecordBatch,
    catalog::TableProvider,
    common::{Result, ScalarValue, config::ConfigOptions},
    datasource::MemTable,
    physical_expr::{
        LexOrdering, PhysicalExpr,
        expressions::{CastExpr, Column, Literal},
    },
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ExecutionPlan, Partitioning,
        aggregates::{AggregateExec, AggregateOutputMode, aggregate_expressions},
        displayable,
    },
    prelude::SessionConfig,
};
use datafusion_datasource::{memory::MemorySourceConfig, source::DataSourceExec};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub(super) struct Capture {
    include_nodes: bool,
    tables: Mutex<Vec<(String, Arc<MemTable>)>>,
    observations: Mutex<Vec<(String, Value)>>,
}

pub(super) fn unavailable(reason: &str, message: &str) -> Value {
    json!({"version":1, "status":"unavailable", "reason":reason, "message":message})
}

impl Capture {
    pub fn new(include_nodes: bool) -> Self {
        Self {
            include_nodes,
            ..Self::default()
        }
    }

    pub fn register(&self, name: &str, table: Arc<MemTable>) {
        self.tables.lock().unwrap().push((name.to_owned(), table));
    }

    pub fn finish(&self, payload: &mut Value, config: &SessionConfig, range: bool) -> Value {
        let mut observations = self.observations.lock().unwrap();
        let [(text, inputs)] = observations.as_mut_slice() else {
            return unavailable("AMBIGUOUS_PLAN", "Expected one optimized physical tree.");
        };
        if payload
            .get("physicalPlan")
            .is_some_and(|plan| plan != text.as_str())
        {
            return unavailable(
                "AMBIGUOUS_PLAN",
                "The displayed physical plan differs from the observed tree.",
            );
        }
        // Analyze normally supplies only the annotated plan. This rendering was
        // taken before execution from the very input wrapped by AnalyzeExec.
        if payload.get("physicalPlan").is_none() {
            payload["physicalPlan"] = json!(text);
        }
        if inputs["status"] == "available" {
            inputs["effectiveSettings"] = json!({
                "targetPartitions":config.target_partitions(),
                "batchSize":config.batch_size(),
                "optimizer":super::optimizer::effective(config),
                "rangeLayout":range,
            });
        }
        inputs.take()
    }

    fn visit(
        &self,
        plan: &dyn ExecutionPlan,
        path: &mut Vec<usize>,
        scans: &mut Vec<Value>,
        nodes: &mut Vec<Value>,
    ) -> std::result::Result<(), Value> {
        if self.include_nodes {
            nodes.push(node_metadata(plan, path).ok_or_else(|| {
                let mut error = unavailable(
                    "METADATA_UNAVAILABLE",
                    "Cannot represent this node's physical properties losslessly.",
                );
                error["path"] = json!(path);
                error
            })?);
        }
        let children = plan.children();
        if children.is_empty() {
            if matches!(plan.name(), "PlaceholderRowExec" | "EmptyExec") {
                return Ok(());
            }
            let scan = plan
                .downcast_ref::<DataSourceExec>()
                .and_then(|exec| self.scan(exec, path))
                .ok_or_else(|| {
                    let mut error = unavailable(
                        "UNSUPPORTED_SOURCE",
                        "Cannot bind this leaf to complete original built-in batches.",
                    );
                    error["path"] = json!(path);
                    error
                })?;
            scans.push(scan);
        }
        for (index, child) in children.into_iter().enumerate() {
            path.push(index);
            self.visit(child.as_ref(), path, scans, nodes)?;
            path.pop();
        }
        Ok(())
    }

    fn scan(&self, exec: &DataSourceExec, path: &[usize]) -> Option<Value> {
        let memory = exec.data_source().downcast_ref::<MemorySourceConfig>()?;
        let original = memory.original_schema();
        let tables = self.tables.lock().unwrap();
        let (name, table) = tables
            .iter()
            .find(|(_, t)| Arc::ptr_eq(&original, &t.schema()))?;
        let schema = exec.schema();
        let mut fields = super::query::schema_fields(&schema);
        for (i, field) in fields.as_array_mut()?.iter_mut().enumerate() {
            let index = match memory.projection() {
                Some(indices) => *indices.get(i)?,
                None => i,
            };
            if original.fields().get(index)? != &schema.fields()[i] {
                return None;
            }
            field["sourceIndex"] = json!(index);
        }

        let distribution = exec.properties().output_partitioning();
        let count = distribution.partition_count();
        if count != memory.partitions().len() {
            return None;
        }
        let partitioning = partitioning(distribution)?;
        let ordering = exec.properties().output_ordering().map(sort_keys);
        let mut partitions = vec![];
        for (index, group) in memory.partitions().iter().enumerate() {
            let mut batches = vec![];
            for batch in group {
                batches.push(source_batch(table, batch)?);
            }
            partitions.push(json!({"index":index,"batches":batches}));
        }
        Some(json!({
            "operator":"DataSourceExec", "path":path, "table":name, "outputSchema":fields,
            "partitioning":partitioning, "ordering":ordering, "fetch":exec.fetch(),
            "partitions":partitions,
        }))
    }
}

fn key(expr: &Arc<dyn PhysicalExpr>) -> Value {
    json!({
        "expression":expr.to_string(),
        "outputIndex":expr.downcast_ref::<Column>().map(Column::index),
    })
}

fn sort_keys(order: &LexOrdering) -> Vec<Value> {
    order
        .iter()
        .map(|sort| {
            let mut result = key(&sort.expr);
            result["descending"] = json!(sort.options.descending);
            result["nullsFirst"] = json!(sort.options.nulls_first);
            result
        })
        .collect()
}

// Wide integers cross the internal JSON boundary as tagged decimal strings;
// the browser binding revives them before structured cloning.
fn scalar_value(value: &ScalarValue) -> Option<Value> {
    if value.is_null() {
        return Some(Value::Null);
    }
    Some(match value {
        ScalarValue::Boolean(v) => json!(v),
        ScalarValue::Int8(v) => json!(v),
        ScalarValue::Int16(v) => json!(v),
        ScalarValue::Int32(v) => json!(v),
        ScalarValue::UInt8(v) => json!(v),
        ScalarValue::UInt16(v) => json!(v),
        ScalarValue::UInt32(v) => json!(v),
        ScalarValue::Int64(Some(v)) => json!({"Int64":v.to_string()}),
        ScalarValue::UInt64(Some(v)) => json!({"UInt64":v.to_string()}),
        ScalarValue::Float32(Some(v)) if v.is_finite() => json!(f64::from(*v)),
        ScalarValue::Float64(Some(v)) if v.is_finite() => json!(v),
        ScalarValue::Utf8(v) | ScalarValue::LargeUtf8(v) | ScalarValue::Utf8View(v) => json!(v),
        _ => return None,
    })
}

fn partitioning(distribution: &Partitioning) -> Option<Value> {
    let count = distribution.partition_count();
    Some(match distribution {
        Partitioning::UnknownPartitioning(_) => json!({"kind":"unknown","count":count}),
        Partitioning::RoundRobinBatch(_) => json!({"kind":"roundRobin","count":count}),
        Partitioning::Hash(keys, _) => json!({"kind":"hash","count":count,
            "keys":keys.iter().map(key).collect::<Vec<_>>(),
            "expressions":keys.iter().map(ToString::to_string).collect::<Vec<_>>()}),
        Partitioning::Range(range) => {
            let cuts = range
                .split_points()
                .iter()
                .map(|point| {
                    point
                        .values()
                        .iter()
                        .map(scalar_value)
                        .collect::<Option<Vec<_>>>()
                })
                .collect::<Option<Vec<_>>>()?;
            json!({"kind":"range","count":count,"keys":sort_keys(range.ordering()),
                "splitPoints":cuts,"boundary":"equal-goes-right"})
        }
    })
}

fn argument(expr: &Arc<dyn PhysicalExpr>, width: usize) -> Option<Value> {
    if let Some(column) = expr.downcast_ref::<Column>() {
        let index = column.index();
        return (index < width).then(|| json!({"kind":"column","inputIndex":index}));
    }
    if let Some(literal) = expr.downcast_ref::<Literal>() {
        let value = literal.value();
        return Some(json!({
            "kind":"literal", "type":value.data_type().to_string(), "value":scalar_value(value)?,
        }));
    }
    // SUM and AVG can insert different casts around the same input column.
    if let Some(cast) = expr.downcast_ref::<CastExpr>() {
        return Some(json!({
            "kind":"cast", "type":cast.cast_type().to_string(), "input":argument(cast.expr(), width)?,
        }));
    }
    // Do not misrepresent an expression such as SUM(a + b) as a single slot.
    let children = expr
        .children()
        .into_iter()
        .map(|child| argument(child, width))
        .collect::<Option<Vec<_>>>()?;
    Some(json!({"kind":"expression","expression":expr.to_string(),"children":children}))
}

fn node_metadata(plan: &dyn ExecutionPlan, path: &[usize]) -> Option<Value> {
    let props = plan.properties();
    let schema = plan.schema();
    let ordering = props.output_ordering().map(|keys| json!({
        "scope":if props.output_partitioning().partition_count()==1 {"global"} else {"partition"},
        "keys":sort_keys(keys),
    }));
    let mut node = json!({
        "path":path, "operator":plan.name(), "outputSchema":super::query::schema_fields(&schema),
        "partitioning":partitioning(props.output_partitioning())?, "ordering":ordering,
    });
    if let Some(agg) = plan.downcast_ref::<AggregateExec>() {
        node["aggregateMode"] = json!(format!("{:?}", agg.mode()));
        // Use the same inputs as DataFusion's accumulators. Merge stages read
        // the child's state slots, not the original raw aggregate expressions.
        let width = agg.input().schema().fields().len();
        let args = aggregate_expressions(
            agg.aggr_expr(),
            agg.mode(),
            agg.group_expr().num_group_exprs(),
        )
        .ok()?;
        let bindings = args
            .iter()
            .map(|group| {
                group
                    .iter()
                    .map(|expr| argument(expr, width))
                    .collect::<Option<Vec<_>>>()
            })
            .collect::<Option<Vec<_>>>()?;
        node["aggregateArguments"] = json!(bindings);
        if matches!(agg.mode().output_mode(), AggregateOutputMode::Partial) {
            // DataFusion emits grouping fields followed by each accumulator's
            // state, which can span multiple fields (e.g. AVG: count and sum).
            let mut offset = agg.group_expr().num_group_exprs();
            let mut states = vec![];
            for expr in agg.aggr_expr() {
                let fields = expr.state_fields().ok()?;
                let end = offset + fields.len();
                if schema.fields().get(offset..end)? != fields.as_slice() {
                    return None;
                }
                states.push((offset..end).collect::<Vec<_>>());
                offset = end;
            }
            if offset != schema.fields().len() {
                return None;
            }
            node["stateFieldIndices"] = json!(states);
        }
    }
    Some(node)
}

// MemTable and MemorySourceConfig shallow-clone whole Arrow batches when
// regrouping. Reject copies/slices rather than matching on row count or values.
fn source_batch(table: &MemTable, batch: &RecordBatch) -> Option<Value> {
    for (p, partition) in table.batches.iter().enumerate() {
        for (b, source) in partition.try_read().ok()?.iter().enumerate() {
            if batch.num_rows() == source.num_rows()
                && batch.num_columns() == source.num_columns()
                && batch
                    .columns()
                    .iter()
                    .zip(source.columns())
                    .all(|(a, b)| Arc::ptr_eq(a, b))
            {
                return Some(
                    json!({"sourcePartition":p, "sourceBatch":b, "rowCount":batch.num_rows()}),
                );
            }
        }
    }
    None
}

impl Capture {
    pub fn observe(&self, plan: &dyn ExecutionPlan, text: String) {
        let mut scans = vec![];
        let mut nodes = vec![];
        let inputs = match self.visit(plan, &mut vec![], &mut scans, &mut nodes) {
            Err(error) => error,
            Ok(()) if scans.is_empty() => unavailable(
                "NO_PHYSICAL_SCAN",
                "The optimized plan contains no source scan.",
            ),
            Ok(()) if self.include_nodes => {
                json!({"version":2,"status":"available","scans":scans,"nodes":nodes})
            }
            Ok(()) => json!({"version":1,"status":"available","scans":scans}),
        };
        self.observations.lock().unwrap().push((text, inputs));
    }
}

impl PhysicalOptimizerRule for Capture {
    fn name(&self) -> &str {
        "capture_simulation_inputs"
    }
    fn schema_check(&self) -> bool {
        true
    }

    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        self.observe(
            plan.as_ref(),
            displayable(plan.as_ref()).indent(false).to_string(),
        );
        Ok(plan)
    }
}
