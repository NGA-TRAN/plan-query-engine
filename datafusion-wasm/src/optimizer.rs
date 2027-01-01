use datafusion::{
    common::{Result, plan_err},
    prelude::SessionConfig,
};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::LazyLock};

const PREFIX: &str = "datafusion.optimizer.";
const DYNAMIC_FILTERS: &str = "enable_dynamic_filter_pushdown";

enum DefaultValue {
    Boolean(bool),
    Integer { default: u32, max: u32 },
}

struct Setting {
    key: String,
    description: &'static str,
    value: DefaultValue,
}

// DataFusion 56 exposes scalar defaults as text. Only admit the two JSON
// types we support, with the same usize range on native and wasm32.
static SETTINGS: LazyLock<BTreeMap<String, Setting>> = LazyLock::new(|| {
    let mut settings = BTreeMap::new();
    for entry in SessionConfig::new().options().entries() {
        let Some(name) = entry.key.strip_prefix(PREFIX) else {
            continue;
        };
        let description = match name {
            // Ignored, unbounded streams, file byte ranges, or a compatibility
            // switch that DataFusion warns can produce incorrect results.
            "use_statistics_registry"
            | "allow_symmetric_joins_without_pruning"
            | "repartition_file_min_size"
            | "enable_physical_uncorrelated_scalar_subquery" => continue,
            DYNAMIC_FILTERS => {
                "Set dynamic filter pushdown for TopK, join and aggregate operators. Explicit per-operator settings in the same request take precedence."
            }
            // Upstream's zero/high examples contradict the actual threshold.
            "subset_repartition_threshold" => {
                "Minimum partition count for accepting a subset of the required keys without repartitioning. Zero always allows subset satisfaction."
            }
            _ => entry.description,
        };
        let Some(raw) = entry.value else { continue };
        let value = if let Ok(default) = raw.parse::<bool>() {
            DefaultValue::Boolean(default)
        } else if let Ok(default) = raw.parse::<u32>() {
            let max = match name {
                "default_filter_selectivity" => 100,
                "max_passes" => 64, // Bound logical optimizer work in the worker.
                _ => u32::MAX,
            };
            DefaultValue::Integer { default, max }
        } else {
            continue;
        };
        settings.insert(
            name.to_owned(),
            Setting {
                key: entry.key,
                description,
                value,
            },
        );
    }
    settings
});

/// JSON catalog embedded in the browser module so discovery needs no worker.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn optimizer_settings() -> String {
    let catalog: Vec<_> = SETTINGS
        .iter()
        .map(|(name, setting)| {
            let mut item = match setting.value {
                DefaultValue::Boolean(default) => json!({
                    "type": "boolean", "default": default, "constraints": {}
                }),
                DefaultValue::Integer { default, max } => json!({
                    "type": "integer", "default": default, "constraints": {"min": 0, "max": max}
                }),
            };
            item["name"] = json!(name);
            item["key"] = json!(setting.key);
            item["description"] = json!(setting.description);
            item
        })
        .collect();
    Value::Array(catalog).to_string()
}

// Read back the validated session, including side effects of umbrella settings.
pub(super) fn effective(config: &SessionConfig) -> Value {
    config
        .options()
        .entries()
        .into_iter()
        .filter_map(|entry| {
            let name = entry.key.strip_prefix(PREFIX)?;
            SETTINGS.get(name)?;
            Some((
                name.to_owned(),
                serde_json::from_str::<Value>(&entry.value?).ok()?,
            ))
        })
        .collect()
}

pub(super) fn apply(config: &mut SessionConfig, overrides: &Value) -> Result<()> {
    let Some(overrides) = overrides.as_object() else {
        return plan_err!("settings.optimizer must be an object of optimizer settings");
    };
    let mut pending = BTreeMap::new();
    for (input, value) in overrides {
        let name = input.strip_prefix(PREFIX).unwrap_or(input);
        let Some(setting) = SETTINGS.get(name) else {
            return plan_err!("Unsupported optimizer setting: {input}");
        };
        match setting.value {
            DefaultValue::Boolean(_) if !value.is_boolean() => {
                return plan_err!("{} must be a boolean", setting.key);
            }
            DefaultValue::Integer { max, .. }
                if !value.as_u64().is_some_and(|n| n <= u64::from(max)) =>
            {
                return plan_err!("{} must be an integer from 0 to {max}", setting.key);
            }
            _ => (),
        }
        if pending.insert(name, (setting, value)).is_some() {
            return plan_err!("Duplicate optimizer setting: {}", setting.key);
        }
    }
    // DataFusion's umbrella switch writes all three individual flags. Apply
    // it first so explicit overrides win regardless of JSON property order.
    let global = pending.remove(DYNAMIC_FILTERS);
    for (setting, value) in global.into_iter().chain(pending.into_values()) {
        config.options_mut().set(&setting.key, &value.to_string())?;
    }
    Ok(())
}
