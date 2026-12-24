//! The control service end to end, over loopback: its public API, its host
//! API over TLS and the certificates it issues, its leader and its store,
//! against fake hosts that speak the host protocol.

mod certificates;
mod e2b;
mod federation;
mod group;
mod grow_disk;
mod images;
mod lease;
mod leaving;
mod lifecycle;
mod metrics;
mod moves;
mod native;
mod pointers;
mod reach;
mod regional;
mod resize;
mod restart;
mod room;
mod support;
mod templates;
