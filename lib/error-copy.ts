export type RouteErrorKind =
  | "setup"
  | "auth"
  | "quota"
  | "timeout"
  | "network"
  | "endpoint"
  | "server"
  | "response"
  | "unknown";

export type RouteError = { kind: RouteErrorKind; message: string };

export function routeErrorCopy(error: RouteError): { title: string; hint: string } {
  switch (error.kind) {
    case "auth":
      return {
        title: "The decision endpoint rejected the API key",
        hint: "Update the Decision API key in Settings → Project Router.",
      };
    case "quota":
      return {
        title: "The decision model has no quota left",
        hint: "Top up the account or switch keys, then press Retry.",
      };
    case "timeout":
      return { title: "The decision model didn't answer in time", hint: "Retry; the endpoint may be busy." };
    case "network":
      return { title: "Couldn't reach the decision endpoint", hint: "Check the base URL and that the gateway is running." };
    case "setup":
      return { title: "Project Router needs setup", hint: "Add the decision model in Settings → Project Router." };
    case "endpoint":
      return { title: "The decision endpoint refused the request", hint: "Check the base URL and model id in Settings." };
    case "server":
      return { title: "The decision endpoint failed", hint: "Retry in a moment." };
    case "response":
      return {
        title: "The decision answer wasn't readable",
        hint: "Check that the endpoint speaks System One and the model id exists.",
      };
    default:
      return { title: "Project Router failed", hint: "Retry, or check the settings." };
  }
}
