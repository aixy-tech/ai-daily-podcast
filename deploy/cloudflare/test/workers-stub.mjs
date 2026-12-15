// `cloudflare:workers` only exists inside workerd. These stand-ins let Node import index.ts so
// the routing in `fetch` can be tested; they implement nothing the routing touches.
export class DurableObject {}
export class WorkflowEntrypoint {}
