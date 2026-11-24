use std::collections::HashMap;
use std::sync::Arc;

use agc_core::domain::HarnessKind;

use crate::manifest::DriverManifest;
use crate::protocol::{DriverError, DriverResult};
use crate::trait_def::AgentDriver;

/// Central registry mapping `HarnessKind` to concrete `AgentDriver` adapters (P1-4).
#[derive(Default)]
pub struct DriverRegistry {
    drivers: HashMap<HarnessKind, Arc<dyn AgentDriver>>,
}

impl DriverRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Registers a driver adapter, failing closed on duplicate `HarnessKind` registration (P1-4).
    pub fn register(&mut self, driver: Arc<dyn AgentDriver>) -> DriverResult<()> {
        let harness = driver.manifest().harness;
        if self.drivers.contains_key(&harness) {
            return Err(DriverError::DuplicateHarness(harness));
        }
        self.drivers.insert(harness, driver);
        Ok(())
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
