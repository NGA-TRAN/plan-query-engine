//! Trusted host-supplied IPC files. One file is one input partition; never
//! infer ordering or clustering from the file order or from sample values.
use datafusion::{
    arrow::{error::ArrowError, ipc::reader::FileReader},
    common::{DataFusionError, Result, plan_err},
    datasource::MemTable,
    prelude::SessionContext,
};
use serde_json::Value;
use std::{io::Cursor, sync::Arc};

pub(crate) fn register(ctx: &SessionContext, tables: &Value, mut bytes: &[u8]) -> Result<()> {
    let invalid = || DataFusionError::Plan("Invalid Arrow IPC table descriptor".into());
    let tables = tables
        .as_array()
        .filter(|t| !t.is_empty())
        .ok_or_else(invalid)?;
    if bytes.len() > 16 * 1024 * 1024 {
        return plan_err!("Arrow IPC dataset exceeds 16 MiB");
    }
    let mut files = 0;
    for table in tables {
        let name = table["name"].as_str().ok_or_else(invalid)?;
        if name.is_empty()
            || !name
                .bytes()
                .enumerate()
                .all(|(i, c)| c.is_ascii_lowercase() || c == b'_' || (i > 0 && c.is_ascii_digit()))
        {
            return Err(invalid());
        }
        let lengths = table["lengths"]
            .as_array()
            .filter(|p| !p.is_empty())
            .ok_or_else(invalid)?;
        files += lengths.len();
        if files > 128 {
            return plan_err!("At most 128 Arrow IPC files per dataset");
        }
        let mut schema = None;
        let mut partitions = Vec::with_capacity(lengths.len());
        for length in lengths {
            let size = length
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or_else(invalid)?;
            let (file, rest) = bytes.split_at_checked(size).ok_or_else(invalid)?;
            bytes = rest;
            let reader = FileReader::try_new(Cursor::new(file), None)?;
            let current = reader.schema();
            if schema.as_ref().is_some_and(|s| s != &current) {
                return plan_err!("Mismatched Arrow schemas for {name}");
            }
            schema = Some(current);
            partitions.push(reader.collect::<std::result::Result<Vec<_>, ArrowError>>()?);
        }
        let provider = MemTable::try_new(schema.ok_or_else(invalid)?, partitions)?;
        if ctx.register_table(name, Arc::new(provider))?.is_some() {
            return plan_err!("Duplicate Arrow table: {name}");
        }
    }
    if !bytes.is_empty() {
        return plan_err!("Unexpected trailing Arrow IPC data");
    }
    Ok(())
}
