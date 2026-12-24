import app from "../src/server.js";

export default function handler(request, response) {
  const url = new URL(request.url || "/", "http://localhost");
  const routePath = url.searchParams.get("__path");
  if (routePath !== null) {
    if (!routePath.startsWith("/api/") && routePath !== "/mcp") {
      response.statusCode = 404;
      response.end("Not found");
      return;
    }
    url.searchParams.delete("__path");
    request.url = `${routePath}${url.search}`;
  }
  return app(request, response);
}
