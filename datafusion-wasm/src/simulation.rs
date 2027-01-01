//! Request-local final optimizer observer. Never execute, replace, or retain a plan.
use datafusion::{
    arrow::record_batch::RecordBatch,
    catalog::TableProvider,
    common::{Result, config::ConfigOptions},
    datasource::MemTable,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{ExecutionPlan, Partitioning, displayable},
    prelude::SessionConfig,
};
use datafusion_datasource::{memory::MemorySourceConfig, source::DataSourceExec};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

#[derive(Debug, Default)]
pub(super) struct Capture {
    tables: Mutex<Vec<(String, Arc<MemTable>)>>,
    observations: Mutex<Vec<(String, Value)>>,
}

pub(super) fn unavailable(reason: &str, message: &str) -> Value {
    json!({"version":1, "status":"unavailable", "reason":reason, "message":message})
}

impl Capture {
    pub fn register(&self, name: &str, table: Arc<MemTable>) {
        self.tables.lock().unwrap().push((name.to_owned(), table));
    }

    pub fn finish(&self, payload: &mut Value, config: &SessionConfig) -> Value {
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
        payload["physicalPlan"] = json!(text);
        if inputs["status"] == "available" {
            inputs["effectiveSettings"] = json!({
                "targetPartitions":config.target_partitions(),
                "batchSize":config.batch_size(),
                "optimizer":super::optimizer::effective(config),
                "rangeLayout":false,
            });
        }
        inputs.take()
    }

    fn visit(
        &self,
        plan: &dyn ExecutionPlan,
        path: &mut Vec<usize>,
        scans: &mut Vec<Value>,
    ) -> std::result::Result<(), Value> {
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
                        "Cannot bind this leaf to complete original Tiny shop batches.",
                    );
                    error["path"] = json!(path);
                    error
                })?;
            scans.push(scan);
        }
        for (index, child) in children.into_iter().enumerate() {
            path.push(index);
            self.visit(child.as_ref(), path, scans)?;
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
        let partitioning = match distribution {
            Partitioning::UnknownPartitioning(_) => json!({"kind":"unknown","count":count}),
            Partitioning::RoundRobinBatch(_) => json!({"kind":"roundRobin","count":count}),
            Partitioning::Hash(keys, _) => json!({"kind":"hash","count":count,
                "expressions":keys.iter().map(ToString::to_string).collect::<Vec<_>>()}),
            Partitioning::Range(_) => return None, // Not part of Tiny shop v1.
        };
        let ordering = exec.properties().output_ordering().map(|keys| {
            keys.iter()
                .map(|key| {
                    json!({
                        "expression":key.expr.to_string(), "descending":key.options.descending,
                        "nullsFirst":key.options.nulls_first,
                    })
                })
                .collect::<Vec<_>>()
        });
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
        let mut scans = vec![];
        let inputs = match self.visit(plan.as_ref(), &mut vec![], &mut scans) {
            Err(error) => error,
            Ok(()) if scans.is_empty() => unavailable(
                "NO_PHYSICAL_SCAN",
                "The optimized plan contains no source scan.",
            ),
            Ok(()) => json!({"version":1,"status":"available","scans":scans}),
        };
        self.observations
            .lock()
            .unwrap()
            .push((displayable(plan.as_ref()).indent(false).to_string(), inputs));
        Ok(plan)
    }
}
