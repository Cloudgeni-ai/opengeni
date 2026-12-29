//! The Opengeni compute host agent.
//!
//! It runs every sandbox on one machine as a microVM, puts idle sandboxes
//! to sleep through the levels of [`compute_core::Level`] and wakes them
//! the moment something needs them. The pure [`compute_core::Host`] decides
//! what to do; this crate does it with a [`compute_engine::Engine`] and a
//! [`Store`], and serves a small local API ([`protocol`]) on a Unix socket.
//!
//! The API's central request is `connect`: wake a sandbox and stream bytes
//! to a port inside it, keeping it awake while the stream is open. Commands,
//! terminals, file access and previews are all that one primitive.

mod agent;
mod capture;
mod chunked;
pub mod client;
pub mod cpu_share;
mod disk_growth;
mod extent_map;
pub mod fleet;
pub mod guest_ports;
pub mod host_memory;
mod image;
mod lanes;
mod layout;
#[cfg(target_os = "linux")]
mod lazy;
#[cfg(target_os = "linux")]
mod logs;
pub mod net;
pub mod observe;
#[cfg(target_os = "linux")]
mod paging;
mod pool;
pub mod restore_notice;
mod resume;
pub mod rootfs;
mod server;
mod state;
mod step;
mod store;
mod threads;
mod working_set;

pub use agent::{
    BusyRule, CommandAsks, DiskGauge, Going, GoingDownSaves, GuestChecks, Handle, HostAgent,
    HostConfig, HostError, Lease, PagerConfig,
};
pub use capture::CaptureProgress;
pub use chunked::{CHUNK_BYTES, Chunked};
pub use compute_protocol::host as protocol;
pub use guest_ports::{GuestPort, Route};
pub use lanes::Lanes;
pub use layout::check_filesystem;
pub use pool::{Keep, PoolConfig, Shape};
pub use server::serve;
pub use store::{
    Archive, Claimed, Directory, FetchInto, FetchedMemory, ImageSize, JailedFile, NoSeed, NoStore,
    Owned, OwnerEpoch, Prefilled, Receipt, SavedFiles, SavedImage, Stamp, Store,
};
pub use threads::Threads;
