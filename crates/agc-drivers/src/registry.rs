use std::collections::HashMap;
use std::sync::Arc;

use agc_core::domain::HarnessKind;

use crate::manifest::DriverManifest;
use crate::trait_def::AgentDriver;

/// Central registry mapping `HarnessKind` to concrete `AgentDriver` adapters.
#[derive(Default)]
pub struct DriverRegistry {
    drivers: HashMap<HarnessKind, Arc<dyn AgentDriver>>,
}

impl DriverRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(&mut self, driver: Arc<dyn AgentDriver>) {
        let harness = driver.manifest().harness;
        self.drivers.insert(harness, driver);
    }

    pub fn get(&self, harness: HarnessKind) -> Option<Arc<dyn AgentDriver>> {
        self.drivers.get(&harness).cloned()
    }

    pub fn list_manifests(&self) -> Vec<DriverManifest> {
        self.drivers
            .values()
            .map(|driver| driver.manifest().clone())
            .collect()
    }
}
