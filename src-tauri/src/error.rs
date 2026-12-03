use serde::Serialize;

/// Stable UI code plus the original diagnostic, which may come from the OS/driver.
#[derive(Serialize, Clone, Debug)]
pub struct AppError {
    pub code: &'static str,
    pub detail: String,
}

impl AppError {
    pub fn new(code: &'static str, detail: impl Into<String>) -> Self { Self { code, detail: detail.into() } }
}
