import "./env.js";
import express from "express";
import cors from "cors";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  advanceOrders,
  addToCart,
  cancelOrder,
  createEvalToken,
  getProfile,
  getMenu,
  getUserForToken,
  login,
  placeOrder,
  previewOrder,
  searchRestaurants,
  signup,
  trackOrder,
  updateProfile,
  viewCart,
  setCartQuantity,
} from "./commerce.js";
import { runAgentTurn } from "./agent.js";
import { handleMcpRequest } from "./mcp.js";
import { getStorageDriver, withState } from "./storage.js";

const app = express();
const port = Number(process.env.PORT || 3000);
const root = path.dirname(fileURLToPath(import.meta.url));

app.use(cors());
app.use(express.json({ limit: "1mb" }));

function getBearer(request) {
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.authorization || "");
  return match ? match[1] : null;
}

function requireUser(request, response, next) {
  const user = getUserForToken(getBearer(request));
  if (!user) {
    response.status(401).json({ error: "Valid bearer token required" });
    return;
  }
  request.user = user;
  return next();
}

function asyncRoute(handler) {
  return (request, response, next) => Promise.resolve(handler(request, response)).catch(next);
}

function stateRoute(handler) {
  return (request, response, next) => {
    const finishResponse = response.end.bind(response);
    let endArguments;
    response.end = (...args) => {
      endArguments = args;
      return response;
    };
    withState(() => handler(request, response, next))
      .then(() => {
        response.end = finishResponse;
        if (endArguments) finishResponse(...endArguments);
      })
      .catch((error) => {
        response.end = finishResponse;
        next(error);
      });
  };
}

function userRoute(handler) {
  return stateRoute((request, response, next) => {
    return requireUser(request, response, () => {
      advanceOrders();
      return handler(request, response, next);
    });
  });
}

app.get("/api/health", stateRoute((_request, response) => response.json({ status: "ok", storage: getStorageDriver() })));

app.post("/api/eval/token", stateRoute((request, response, next) => {
  try {
    response.status(201).json({ token: createEvalToken(request.body || {}) });
  } catch (error) {
    next(error);
  }
}));

app.post("/api/auth/signup", stateRoute((request, response, next) => {
  try {
    response.status(201).json(signup(request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.post("/api/auth/login", stateRoute((request, response, next) => {
  try {
    response.json(login(request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.get("/api/profile", userRoute((request, response) => response.json(getProfile(request.user))));

app.patch("/api/profile", userRoute((request, response, next) => {
  try {
    response.json(updateProfile(request.user, request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.get("/api/restaurants", userRoute((request, response) => response.json(searchRestaurants(request.user, request.query))));

app.get("/api/restaurants/:id/menu", userRoute((request, response, next) => {
  try {
    response.json(getMenu(request.user, request.params.id, request.query));
  } catch (error) {
    next(error);
  }
}));

app.get("/api/cart", userRoute((request, response) => response.json(viewCart(request.user))));

app.post("/api/cart/items", userRoute((request, response, next) => {
  try {
    response.status(201).json(addToCart(request.user, request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.patch("/api/cart/items/:dishId", userRoute((request, response, next) => {
  try {
    response.json(setCartQuantity(request.user, request.params.dishId, Number(request.body?.quantity)));
  } catch (error) {
    next(error);
  }
}));

app.post("/api/orders/preview", userRoute((request, response, next) => {
  try {
    response.json(previewOrder(request.user, request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.post("/api/orders", userRoute((request, response, next) => {
  try {
    response.status(201).json(placeOrder(request.user, request.body || {}));
  } catch (error) {
    next(error);
  }
}));

app.get("/api/orders/:id", userRoute((request, response, next) => {
  try {
    response.json(trackOrder(request.user, request.params.id));
  } catch (error) {
    next(error);
  }
}));

app.delete("/api/orders/:id", userRoute((request, response, next) => {
  try {
    response.json(cancelOrder(request.user, request.params.id));
  } catch (error) {
    next(error);
  }
}));

app.post("/api/chat", userRoute(asyncRoute(async (request, response) => {
  const { message, threadId } = request.body || {};
  if (typeof message !== "string" || !message.trim()) {
    response.status(400).json({ error: "message is required" });
    return;
  }
  if (typeof threadId !== "string" || !threadId || threadId.length > 100) {
    response.status(400).json({ error: "threadId is required" });
    return;
  }
  response.status(200);
  response.set({
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  response.flushHeaders();
  const emit = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  try {
    const result = await runAgentTurn(request.user, threadId, message, emit);
    emit({ type: "done", needsConfirmation: result.needsConfirmation || false, needsClarification: result.needsClarification || false, order: result.order || null, cost: result.cost || 0 });
  } catch (error) {
    emit({ type: "error", message: error.message || "Agent request failed" });
  }
  response.end();
})));

app.all(["/mcp", "/api/mcp"], stateRoute(asyncRoute(handleMcpRequest)));

app.use(express.static(path.resolve(root, "../dist")));
app.get("/{*path}", (request, response, next) => {
  if (request.path.startsWith("/api/") || request.path === "/mcp") {
    response.status(404).json({ error: "Not found" });
    return;
  }
  response.sendFile(path.resolve(root, "../dist/index.html"), (error) => {
    if (error) next(error);
  });
});

app.use((error, _request, response, _next) => {
  const status = error.statusCode || (error.message?.includes("not found") ? 404 : 400);
  response.status(status).json({ error: error.message || "Request failed" });
});

export default app;

const entrypoint = process.argv[1] && path.resolve(process.argv[1]);
if (entrypoint === fileURLToPath(import.meta.url)) {
  app.listen(port, () => {
    console.log(`Twiggy Commerce API and MCP server listening at http://localhost:${port}`);
  });
}
