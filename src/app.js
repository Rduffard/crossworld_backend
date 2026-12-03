const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const http = require("http");
const express = require("express");
const cors = require("cors");
const mongoose = require("mongoose");
const { errors } = require("celebrate");
const { Server } = require("socket.io");

const mainRouter = require("./routes/index");
const errorHandler = require("./core/middleware/errorHandler");
const { requestLogger, errorLogger } = require("./core/middleware/logger");
const {
  registerCommunitySockets,
} = require("./modules/community/sockets/communitySocket");

const connectDB = require("./config/db");
const { PORT } = require("./config/env");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: true,
    credentials: true,
  },
});

void connectDB();

const corsMiddleware = cors({ origin: true, credentials: true });

app.use(requestLogger);
app.use(corsMiddleware);

// body parsing
app.use(express.json());

const releaseFile = join(__dirname, "release-revision.txt");
let releaseRevision;
try {
  releaseRevision = readFileSync(releaseFile, "utf8").trim();
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

// routes
app.get("/healthz", (_req, res) => {
  if (releaseRevision) res.set("X-Crossworld-Revision", releaseRevision);
  res.sendStatus(mongoose.connection.readyState === 1 ? 200 : 503);
});

app.use("/", mainRouter);

// error logging + handling
app.use(errorLogger);
app.use(errors());
app.use(errorHandler);

registerCommunitySockets(io);

// server
server.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});

module.exports = {
  app,
  server,
  io,
};
