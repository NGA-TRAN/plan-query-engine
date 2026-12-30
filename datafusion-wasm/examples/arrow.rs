//! Produce a small typed fixture and the native result for the browser check.
use datafusion::arrow::{
    array::{ArrayRef, Date32Array, Decimal128Array, Int64Array},
    ipc::writer::FileWriter,
    record_batch::RecordBatch,
};
use plan_query_engine::query_arrow;
use serde_json::{Value, json};
use std::sync::Arc;

fn file(batch: RecordBatch) -> Vec<u8> {
    let mut bytes = Vec::new();
    {
        let mut writer = FileWriter::try_new(&mut bytes, &batch.schema()).unwrap();
        writer.write(&batch).unwrap();
        writer.finish().unwrap();
    }
    bytes
}

fn main() {
    let sales = |day, amount: Option<i128>| {
        let dates: ArrayRef = Arc::new(Date32Array::from(vec![day]));
        let values = Decimal128Array::from(vec![amount])
            .with_precision_and_scale(20, 2)
            .unwrap();
        file(
            RecordBatch::try_from_iter_with_nullable([
                ("sold", dates, false),
                ("amount", Arc::new(values) as ArrayRef, true),
            ])
            .unwrap(),
        )
    };
    let a = sales(1, Some(9_007_199_254_740_993));
    let b = sales(2, None);
    let ids: ArrayRef = Arc::new(Int64Array::from(vec![9_007_199_254_740_993]));
    let c = file(RecordBatch::try_from_iter([("id", ids)]).unwrap());
    let descriptor = json!({
        "dataset": {"id": "ledger", "version": "1"},
        "tables": [
            {"name": "sales", "lengths": [a.len(), b.len()]},
            {"name": "shops", "lengths": [c.len()]}
        ]
    });
    let request = json!({
        "version": 1, "id": "native", "action": "run",
        "dataset": descriptor["dataset"],
        "sql": "SELECT sold, amount, id FROM sales CROSS JOIN shops ORDER BY sold",
        "settings": {"targetPartitions": 2, "batchSize": 1024}, "previewRows": 10
    });
    let bytes = [&a[..], &b[..], &c[..]].concat();
    let native: Value = serde_json::from_str(&query_arrow(
        &request.to_string(),
        &descriptor.to_string(),
        &bytes,
    ))
    .unwrap();
    assert_eq!(native["status"], "ok", "{native}");
    assert_eq!(
        native["result"]["rows"],
        json!([
            ["1970-01-02", "90071992547409.93", "9007199254740993"],
            ["1970-01-03", null, "9007199254740993"]
        ])
    );
    println!(
        "{}",
        json!({"sales": [a, b], "shops": [c], "native": native})
    );
}
