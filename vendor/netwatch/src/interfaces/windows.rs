// stillfail: use netdev's Win32 IP Helper API (`GetAdaptersAddresses` + UDP route lookup)
// instead of WMI/COM (`Win32_IP4RouteTable`). WMI out-of-process COM/RPC hangs for tens of
// minutes under Windows WMI/memory pressure, stalling `iroh::Endpoint::bind()` and `netmon`,
// and `Win32_IP4RouteTable.Name` returned `"0.0.0.0"` rather than the adapter GUID key used in
// `State.interfaces`.

use tracing::warn;

use super::DefaultRouteDetails;
pub(super) use super::netdev_impl::{get_state, home_router};

fn get_default_route() -> Option<DefaultRouteDetails> {
    let iface = netdev::interface::get_default_interface().ok()?;
    Some(DefaultRouteDetails {
        interface_name: iface.name,
    })
}

pub async fn default_route() -> Option<DefaultRouteDetails> {
    match tokio::task::spawn_blocking(get_default_route).await {
        Ok(route) => route,
        Err(err) => {
            warn!("default route task panicked: {:#?}", err);
            None
        }
    }
}
