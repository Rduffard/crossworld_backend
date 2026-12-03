import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { startHttp, stopHttp } from "../helpers/http.mjs";
import { verifyTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);
const input = JSON.parse(process.env.SQUASH_REPLAY_FIXTURE);
await verifyTestMongo(input.uri, input.pid);
const express = require("express");
const mongoose = require("mongoose");
await mongoose.connect(input.uri);
let server;
try {
  const app = express();
  app.use(express.json());
  app.use("/squash", require("../../src/modules/squash/routes"));
  app.use(require("../../src/core/middleware/errorHandler"));
  server = await startHttp(app);
  const jwt = require("jsonwebtoken");
  const { JWT_SECRET } = require("../../src/config/env");
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/squash" + input.root, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + jwt.sign({ _id: input.actorId }, JWT_SECRET),
      "Content-Type": "application/json",
      "Idempotency-Key": input.key,
    },
    body: JSON.stringify(input.payload),
  });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).id, input.itemId);
  console.log("Fresh backend process replayed the original creation.");
} finally {
  if (server) await stopHttp(server);
  await mongoose.disconnect();
}
