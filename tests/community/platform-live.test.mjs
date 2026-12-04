
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { test } from "node:test";
import { startHttp, stopHttp } from "../helpers/http.mjs";
import { startTestMongo } from "../support/mongo-fixture.mjs";

const require = createRequire(import.meta.url);
const express = require("express");
const mongoose = require("mongoose");
const { errors } = require("celebrate");
const routes = require("../../src/routes");
const errorHandler = require("../../src/core/middleware/errorHandler");
const origin = "https://www.crossworldcreative.com";

test("Community membership, durable forum and chat records stay scoped to their own spaces", { timeout: 60000 }, async (t) => {
  const { uri } = await startTestMongo(t);
  await mongoose.connect(uri);
  let server;
  let base;
  async function listen() {
    const app = express();
    app.use(express.json());
    app.use(routes);
    app.use(errors());
    app.use(errorHandler);
    server = await startHttp(app);
    base = "http://127.0.0.1:" + server.address().port;
  }

  async function request(method, path, { actor, body, status = 200 } = {}) {
    const headers = { Origin: origin };
    if (actor) headers.Authorization = "Bearer " + actor.token;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(base + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : await response.text();
    assert.ok([status].flat().includes(response.status), method + " " + path + ": " + response.status + " " + (data?.message ?? ""));
    return data;
  }

  async function signup(name) {
    const email = randomUUID() + "@example.com";
    const password = randomUUID();
    await request("POST", "/auth/signup", {
      body: { name, email, password, avatar: origin + "/favicon.png" },
      status: 201,
    });
    return request("POST", "/auth/signin", { body: { email, password } });
  }

  try {
    await listen();
    const [publicOwner, privateOwner, member] = await Promise.all([
      signup("Public host"), signup("Private host"), signup("Community member"),
    ]);
    const readDenied = [401, 403, 404];
    const community = "/community";
    const publicSpace = await request("POST", community + "/spaces", {
      actor: publicOwner, status: 201, body: { name: "Public reading room", visibility: "public", joinMode: "open" },
    });
    const privateSpace = await request("POST", community + "/spaces", {
      actor: privateOwner, status: 201, body: { name: "Private working room", visibility: "private", joinMode: "request" },
    });
    const publicPath = community + "/spaces/" + publicSpace._id;
    const privatePath = community + "/spaces/" + privateSpace._id;

    await request("POST", community + "/spaces", {
      actor: publicOwner, status: 409, body: { name: "Reserved room name", slug: "crossworld-creative" },
    });
    const renamed = await request("PATCH", publicPath, {
      actor: publicOwner, body: { name: "Public reading workshop" },
    });
    assert.equal(renamed.slug, publicSpace.slug);
    const anonymousDirectory = await request("GET", community + "/spaces");
    assert.deepEqual(anonymousDirectory.map((space) => space._id), [publicSpace._id]);
    await request("GET", privatePath + "/threads", { status: readDenied });
    await request("GET", privatePath + "/threads", { actor: publicOwner, status: readDenied });

    await request("POST", publicPath + "/join", { actor: member });
    await request("POST", privatePath + "/request", { actor: member, status: [200, 202] });
    await request("GET", privatePath + "/threads", { actor: member, status: readDenied });
    await request("POST", privatePath + "/members/" + member.user._id + "/approve", {
      actor: publicOwner, status: readDenied,
    });
    await request("POST", privatePath + "/members/" + member.user._id + "/approve", { actor: privateOwner });

    const threadDraft = { title: "A saved discussion", body: "The first post", clientId: randomUUID() };
    const thread = await request("POST", privatePath + "/threads", { actor: member, body: threadDraft, status: 201 });
    const repeated = await request("POST", privatePath + "/threads", {
      actor: member, body: threadDraft, status: [200, 201],
    });
    assert.equal(repeated._id, thread._id);
    const threadPath = community + "/threads/" + thread._id;
    const reply = await request("POST", threadPath + "/comments", {
      actor: privateOwner, body: { body: "The saved reply", clientId: randomUUID() }, status: 201,
    });
    await request("GET", threadPath + "/comments", { actor: publicOwner, status: readDenied });

    const channel = await request("POST", privatePath + "/channels", {
      actor: privateOwner, body: { name: "Private chat" }, status: 201,
    });
    const messages = privatePath + "/channels/" + channel._id + "/messages";
    await request("GET", messages, { actor: publicOwner, status: readDenied });
    const draft = { body: "The saved chat message", clientId: randomUUID() };
    const message = await request("POST", messages, { actor: member, body: draft, status: 201 });
    const repeatedMessage = await request("POST", messages, { actor: member, body: draft });
    assert.equal(repeatedMessage._id, message._id);

    await stopHttp(server);
    server = undefined;
    await mongoose.disconnect();
    await mongoose.connect(uri);
    await listen();

    const persistedThreads = await request("GET", privatePath + "/threads", { actor: member });
    assert.deepEqual(persistedThreads.threads.map((entry) => entry._id), [thread._id]);
    const persistedReplies = await request("GET", threadPath + "/comments", { actor: member });
    assert.deepEqual(persistedReplies.comments.map((entry) => [entry._id, entry.body]), [[reply._id, "The saved reply"]]);
    const persistedMessages = await request("GET", messages, { actor: member });
    assert.deepEqual(persistedMessages.items.map((entry) => [entry._id, entry.body]), [[message._id, draft.body]]);
    await request("GET", threadPath + "/comments", { actor: publicOwner, status: readDenied });
    await request("GET", messages, { status: 401 });
  } finally {
    if (server) await stopHttp(server);
    await mongoose.disconnect();
  }
});
