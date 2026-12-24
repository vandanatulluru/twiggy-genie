import app from "../src/server.js";

export default function handler(request, response) {
  if (request.url?.startsWith("/api/mcp")) {
    request.url = request.url.replace(/^\/api\/mcp/, "/mcp");
  }
  return app(request, response);
}
