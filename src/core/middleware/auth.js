const jwt = require("jsonwebtoken");
const { JWT_SECRET } = require("../../config/env");
const UnauthorizedError = require("../errors/unauthorized-error");
const session = require("../../modules/auth/session");

module.exports = async (req, res, next) => {
  const { authorization } = req.headers;

  if (!authorization || !authorization.startsWith("Bearer ")) {
    return next(new UnauthorizedError("Authorization required"));
  }

  const token = authorization.replace("Bearer ", "");

  try {
    req.user = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] });
    if (req.user.iss === "crossworld-session" &&
      (req.user.aud !== "api" || !await session.active(req.user._id, req.user.sid))) {
      return next(new UnauthorizedError("Authorization required"));
    }
  } catch {
    return next(new UnauthorizedError("Authorization required"));
  }

  return next();
};
