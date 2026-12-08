use std::collections::HashMap;
use std::sync::Arc;

use acr_core::domain::HarnessKind;

use crate::manifest::DriverManifest;
use crate::protocol::{DriverError, DriverResult};
use crate::trait_def::AgentDriver;

/// Central registry mapping `HarnessKind` to concrete `AgentDriver` adapters (P1-4, P2.2).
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

    /// Atomically registers a batch of drivers: preflights ALL harnesses for duplicates before
    /// inserting ANY entry so partial registration cannot occur (`P2.2`).
    pub fn register_batch(&mut self, batch: Vec<Arc<dyn AgentDriver>>) -> DriverResult<()> {
        let mut seen = std::collections::HashSet::with_capacity(batch.len());
        for driver in &batch {
            let harness = driver.manifest().harness;
            if self.drivers.contains_key(&harness) || !seen.insert(harness) {
                return Err(DriverError::DuplicateHarness(harness));
            }
        }
        for driver in batch {
            self.drivers.insert(driver.manifest().harness, driver);
        }
        Ok(())
    }

    pub fn get(&self, harness: HarnessKind) -> Option<Arc<dyn AgentDriver>> {
        self.drivers.get(&harness).cloned()
    }

    pub fn replace(&mut self, driver: Arc<dyn AgentDriver>) {
        self.drivers.insert(driver.manifest().harness, driver);
    }

    /// Returns registered manifests sorted deterministically by `driver_id` (`P2.2`).
    pub fn list_manifests(&self) -> Vec<DriverManifest> {
        let mut manifests: Vec<DriverManifest> = self
            .drivers
            .values()
            .map(|driver| driver.manifest().clone())
            .collect();
        manifests.sort_by(|a, b| a.driver_id.cmp(&b.driver_id));
        manifests
    }
}
