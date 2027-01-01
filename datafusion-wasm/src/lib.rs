//! Read-only DataFusion SQL over trusted inline fixtures or Arrow IPC files.
mod arrow_input;
mod bike_range;
mod optimizer;
mod query;
mod simulation;
pub use optimizer::optimizer_settings;
pub use query::{query_arrow, query_sql};

use datafusion::{
    arrow::{
        array::{
            ArrayRef, BooleanArray, Float64Array, Int32Array, Int64Array, StringArray, UInt64Array,
        },
        datatypes::{DataType, Field, Schema},
        record_batch::RecordBatch,
    },
    common::{DataFusionError, Result},
    datasource::MemTable,
};
use serde_json::Value;
use std::sync::Arc;

/// One column of `rows`, read by the field's name. Missing or null values are
/// nulls.
fn column(field: &Field, rows: &[Value]) -> ArrayRef {
    let values = rows.iter().map(|row| &row[field.name()]);
    match field.data_type() {
        DataType::Int32 => Arc::new(
            values
                .map(|v| v.as_i64().map(|n| n as i32))
                .collect::<Int32Array>(),
        ),
        // Wide fixture cells may be decimal strings so the JS → JSON boundary
        // never requires conversion to a lossy floating-point number.
        DataType::Int64 => Arc::new(
            values
                .map(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
                .collect::<Int64Array>(),
        ),
        DataType::UInt64 => Arc::new(
            values
                .map(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok()))
                .collect::<UInt64Array>(),
        ),
        DataType::Float64 => Arc::new(values.map(Value::as_f64).collect::<Float64Array>()),
        DataType::Boolean => Arc::new(values.map(Value::as_bool).collect::<BooleanArray>()),
        _ => Arc::new(values.map(Value::as_str).collect::<StringArray>()),
    }
}

/// A memory table from JSON:
/// `{"columns": [{"name": "k", "type": "int32", "nullable": true}, ...],
///   "batches": [...]}` for one partition, or `"partitions": [[...], ...]` for
/// several. Types are int32, int64, uint64, float64, utf8 and boolean; columns are
/// nullable unless `"nullable": false`.
fn memory_table(name: &str, spec: &Value) -> Result<MemTable> {
    let invalid = |what: String| DataFusionError::Plan(format!("table {name}: {what}"));
    let fields = spec["columns"]
        .as_array()
        .ok_or_else(|| invalid("missing columns".into()))?
        .iter()
        .map(|c| {
            let column = c["name"]
                .as_str()
                .ok_or_else(|| invalid("a column has no name".into()))?;
            let data_type = match c["type"].as_str() {
                Some("int32") => DataType::Int32,
                Some("int64") => DataType::Int64,
                Some("uint64") => DataType::UInt64,
                Some("float64") => DataType::Float64,
                Some("utf8") => DataType::Utf8,
                Some("boolean") => DataType::Boolean,
                other => return Err(invalid(format!("unsupported type {other:?} for {column}"))),
            };
            Ok(Field::new(
                column,
                data_type,
                c["nullable"].as_bool().unwrap_or(true),
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    let schema = Arc::new(Schema::new(fields));
    let parse_batches = |value: &Value| -> Result<Vec<RecordBatch>> {
        value
            .as_array()
            .ok_or_else(|| invalid("missing batches".into()))?
            .iter()
            .map(|batch| {
                let rows = batch
                    .as_array()
                    .ok_or_else(|| invalid("a batch is not a list of rows".into()))?;
                let columns = schema.fields().iter().map(|f| column(f, rows)).collect();
                Ok(RecordBatch::try_new(schema.clone(), columns)?)
            })
            .collect()
    };
    let partitions = if let Some(parts) = spec.get("partitions") {
        parts
            .as_array()
            .ok_or_else(|| invalid("partitions is not a list".into()))?
            .iter()
            .map(parse_batches)
            .collect::<Result<Vec<_>>>()?
    } else {
        vec![parse_batches(&spec["batches"])?]
    };
    MemTable::try_new(schema, partitions)
}
