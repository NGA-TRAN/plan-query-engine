//! Experimental, read-only Bike share scan. Ranges describe where a row
//! belongs, whereas ordering describes the sequence within each partition.
use datafusion::{
    arrow::{array::Int32Array, datatypes::SchemaRef},
    catalog::{Session, TableProvider},
    common::{Result, ScalarValue, plan_err},
    datasource::MemTable,
    logical_expr::{Expr, TableType},
    physical_expr::{PhysicalSortExpr, RangePartitioning, SplitPoint, expressions::col},
    physical_plan::{ExecutionPlan, Partitioning},
    prelude::col as logical_col,
};
use datafusion_datasource::source::DataSourceExec;
use std::sync::Arc;

const CUTS: [i32; 3] = [3, 9, 16];

#[derive(Debug)]
pub(super) struct BikeRange {
    pub(super) table: Arc<MemTable>,
    key: &'static str,
}

impl BikeRange {
    pub(super) fn new(table: MemTable, rides: bool) -> Result<Self> {
        let key = if rides { "station_id" } else { "id" };
        if table.batches.len() != CUTS.len() + 1 {
            return plan_err!("Expected four Bike share ranges");
        }
        // Validate the actual typed columns, including order across batches,
        // before allowing the optimizer to skip a shuffle or sort.
        for (index, partition) in table.batches.iter().enumerate() {
            let batches = partition.try_read().map_err(|_| {
                datafusion::common::DataFusionError::Plan("Unavailable Bike share batches".into())
            })?;
            let mut previous = None;
            for batch in batches.iter() {
                let values = |name: &str| {
                    batch
                        .column_by_name(name)
                        .and_then(|column| column.as_any().downcast_ref::<Int32Array>())
                };
                let (Some(ids), Some(hours)) =
                    (values(key), values(if rides { "start_hour" } else { key }))
                else {
                    return plan_err!("Expected integer Bike share keys");
                };
                for (id, hour) in ids.iter().zip(hours.iter()) {
                    let (Some(id), Some(hour)) = (id, hour) else {
                        return plan_err!("Null Bike share key");
                    };
                    if CUTS.partition_point(|cut| id >= *cut) != index
                        || previous.is_some_and(|prev| prev > (id, hour))
                    {
                        return plan_err!("Bad Bike share range or order in partition {index}");
                    }
                    previous = Some((id, hour));
                }
            }
        }
        let mut sort = vec![logical_col(key).sort(true, true)];
        if rides {
            sort.push(logical_col("start_hour").sort(true, true));
        }
        Ok(Self {
            table: Arc::new(table.with_sort_order(vec![sort])),
            key,
        })
    }
}

#[async_trait::async_trait]
impl TableProvider for BikeRange {
    fn schema(&self) -> SchemaRef {
        self.table.schema()
    }
    fn table_type(&self) -> TableType {
        TableType::Base
    }

    async fn scan(
        &self,
        state: &dyn Session,
        projection: Option<&[usize]>,
        filters: &[Expr],
        limit: Option<usize>,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let scan = self.table.scan(state, projection, filters, limit).await?;
        let schema = scan.schema();
        if schema.index_of(self.key).is_err() {
            return Ok(scan);
        }
        let Some(source) = scan.downcast_ref::<DataSourceExec>() else {
            return plan_err!("Expected an in-memory scan");
        };
        let range = RangePartitioning::try_new(
            [PhysicalSortExpr::new_default(col(self.key, &schema)?)].into(),
            CUTS.into_iter()
                .map(|cut| SplitPoint::new(vec![ScalarValue::Int32(Some(cut))]))
                .collect(),
        )?;
        Ok(Arc::new(
            source.clone().with_partitioning(Partitioning::Range(range)),
        ))
    }
}
