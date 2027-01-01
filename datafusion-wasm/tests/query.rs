use plan_query_engine::{optimizer_settings, query_sql};
use serde_json::{Value, json};

fn request() -> Value {
    json!({
        "version": 1,
        "id": "check",
        "dataset": {"id": "tiny-shop", "version": "1"},
        "action": "run",
        "sql": "SELECT id FROM orders ORDER BY id",
        "previewRows": 1,
        "settings": {"targetPartitions": 4, "batchSize": 2}
    })
}

fn shop() -> Value {
    let table = json!({
        "columns": [{"name": "id", "type": "int32"}],
        "batches": [[{"id": 2}, {"id": 1}]]
    });
    json!({"orders": table, "users": table})
}

fn query(request: &Value, tables: &Value) -> Value {
    serde_json::from_str(&query_sql(&request.to_string(), &tables.to_string())).unwrap()
}

#[test]
fn run_explain_and_analyze_return_distinct_payloads() {
    let mut input = request();
    let tables = shop();
    let run = query(&input, &tables);
    assert_eq!(run["status"], "ok", "{run}");
    assert_eq!(run["request"], input);
    assert_eq!(run["version"], 1);
    assert_eq!(run["engineVersion"], "56.0.0");
    assert_eq!(run["result"]["rows"], json!([["1"]]));
    assert_eq!(run["result"]["totalRows"], 2);
    assert_eq!(run["result"]["truncated"], true);

    input["action"] = json!("explain");
    let explain = query(&input, &tables);
    assert!(explain["logicalPlan"].is_string(), "{explain}");
    assert_eq!(explain["physicalPlan"], run["physicalPlan"]);
    assert!(explain.get("result").is_none());

    input["action"] = json!("analyze");
    let analyze = query(&input, &tables);
    assert!(analyze["measuredPlan"].is_string(), "{analyze}");
    assert!(analyze.get("result").is_none());
}

#[test]
fn run_v2_binds_the_executed_scan_without_changing_the_preview() {
    let tables = shop();
    let mut input = request();
    let plain = query(&input, &tables);
    input["simulationInputs"] = json!({"version":2});
    let bound = query(&input, &tables);
    assert_eq!(bound["physicalPlan"], plain["physicalPlan"]);
    assert_eq!(bound["result"], plain["result"]);
    let inputs = &bound["simulationInputs"];
    assert_eq!(inputs["status"], "available", "{bound}");
    assert_eq!(inputs["version"], 2);
    assert_eq!(inputs["scans"][0]["table"], "orders");
    assert_eq!(inputs["scans"][0]["outputSchema"][0]["sourceIndex"], 0);
    assert_eq!(
        inputs["nodes"][0]["outputSchema"],
        bound["result"]["fields"]
    );
    assert!(inputs.get("tables").is_none());

    input["previewRows"] = json!(0);
    let empty = query(&input, &tables);
    assert_eq!(empty["result"]["rows"], json!([]));
    assert_eq!(empty["result"]["totalRows"], 2);
    assert_eq!(empty["result"]["truncated"], true);
    assert_eq!(empty["simulationInputs"], *inputs);
}

#[test]
fn native_optimizer_catalog_matches_the_browser_and_enforces_wasm_limits() {
    let catalog: Value = serde_json::from_str(&optimizer_settings()).unwrap();
    let browser: Value =
        serde_json::from_str(include_str!("../../src/core/optimizerSettings.json")).unwrap();
    assert_eq!(catalog, browser);

    let mut input = request();
    let tables = shop();
    let key = "datafusion.optimizer.hash_join_single_partition_threshold";
    input["sql"] = json!(format!("SHOW {key}"));
    input["settings"]["optimizer"] = json!({key: u32::MAX});
    let run = query(&input, &tables);
    assert_eq!(run["result"]["rows"], json!([[key, "4294967295"]]));
    input["settings"]["optimizer"] = json!({key: u64::from(u32::MAX) + 1});
    let error = query(&input, &tables);
    assert_eq!(error["status"], "error");
    assert!(error["diagnostics"][0].as_str().unwrap().contains(key));
}

#[test]
fn rejects_writes_and_mismatched_fixtures() {
    let tables = shop();
    let mut input = request();
    input["sql"] = json!("DROP TABLE orders");
    assert_eq!(query(&input, &tables)["status"], "error");

    let mut input = request();
    input["settings"]["rangeLayout"] = json!(true);
    assert_eq!(query(&input, &tables)["status"], "error");
    input["dataset"]["id"] = json!("bike-share");
    let error = query(&input, &tables);
    assert_eq!(error["status"], "error");
    assert!(
        error["diagnostics"][0]
            .as_str()
            .unwrap()
            .contains("bike-share")
    );
    input["dataset"]["id"] = json!("tiny-shop");
    let mut extra = shop();
    extra["rides"] = extra["users"].clone();
    assert_eq!(query(&input, &extra)["status"], "error");
    input["dataset"]["version"] = json!("2");
    assert_eq!(query(&input, &tables)["status"], "error");
}

#[test]
fn wide_fixture_integers_cross_the_json_boundary_exactly() {
    let mut tables = shop();
    tables["orders"] = json!({
        "columns":[{"name":"lo","type":"int64"},{"name":"hi","type":"uint64"}],
        "batches":[[{"lo":"-9223372036854775808","hi":"18446744073709551615"}]]
    });
    let mut input = request();
    input["sql"] = json!("SELECT lo, hi FROM orders");
    assert_eq!(
        query(&input, &tables)["result"]["rows"],
        json!([["-9223372036854775808", "18446744073709551615"]])
    );
}

#[test]
fn bike_ranges_include_split_points_and_validate_order_across_batches() {
    let mut input = request();
    input["dataset"]["id"] = json!("bike-share");
    input["settings"]["rangeLayout"] = json!(true);
    input["sql"] = json!("SELECT station_id FROM rides ORDER BY station_id, start_hour");
    input["previewRows"] = json!(5);
    let ids = json!({
        "columns": [{"name": "id", "type": "int32"}],
        "partitions": [[[{"id": 2}]], [[{"id": 3}]], [[{"id": 9}]], [[{"id": 16}]]]
    });
    let mut tables = json!({
        "stations": ids,
        "neighborhoods": ids,
        "passes": ids,
        "rides": {
            "columns": [
                {"name": "station_id", "type": "int32"},
                {"name": "start_hour", "type": "int32"}
            ],
            "partitions": [
                [[{"station_id": 2, "start_hour": 1}]],
                [[{"station_id": 3, "start_hour": 2}], [{"station_id": 3, "start_hour": 3}]],
                [[{"station_id": 9, "start_hour": 4}]],
                [[{"station_id": 16, "start_hour": 5}]]
            ]
        }
    });
    let run = query(&input, &tables);
    assert_eq!(run["status"], "ok", "{run}");
    assert_eq!(
        run["result"]["rows"],
        json!([["2"], ["3"], ["3"], ["9"], ["16"]])
    );
    let mut explain = input.clone();
    explain["action"] = json!("explain");
    explain["simulationInputs"] = json!({"version":2});
    explain["sql"] = json!("SELECT station_id, start_hour FROM rides");
    let result = query(&explain, &tables);
    let node = &result["simulationInputs"]["nodes"][0];
    assert_eq!(
        node["partitioning"]["splitPoints"],
        json!([[3], [9], [16]]),
        "{result}"
    );
    assert_eq!(node["partitioning"]["boundary"], "equal-goes-right");
    assert_eq!(node["ordering"]["scope"], "partition");
    assert_eq!(node["ordering"]["keys"][1]["outputIndex"], 1);
    tables["rides"]["partitions"][1][1][0]["start_hour"] = json!(1);
    let error = query(&input, &tables);
    assert_eq!(error["status"], "error");
    assert!(
        error["diagnostics"][0]
            .as_str()
            .unwrap()
            .contains("partition 1")
    );
}
