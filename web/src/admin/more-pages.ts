// The console's pages away from its first screen (the relays, Monoid Hub, the clients' numbers): a file of their own,
// fetched once the console is up (console.tsx), so what the first screen waits on is only its own.
export { HubPage } from "./hub.tsx";
export { MetricsPage } from "./metrics.tsx";
export { RelaysPage } from "./relays.tsx";
