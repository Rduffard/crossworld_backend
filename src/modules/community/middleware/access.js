const auth = require("../../../core/middleware/auth");
const CommunityMembership = require("../models/CommunityMembership");
const ForbiddenError = require("../../../core/errors/forbidden-error");
const UnauthorizedError = require("../../../core/errors/unauthorized-error");

const userIdOf = (user) => String(user?._id || user?.id || user || "");
const userIdsMatch = (left, right) => Boolean(left && right && String(left) === String(right));
const activeRestriction = (until) => Boolean(until && new Date(until).getTime() > Date.now());

const isSpaceOwner = (userId, space) =>
  userIdsMatch(userIdOf(userId), space?.owner?._id || space?.owner);

const getMembership = async (userId, spaceId) => {
  if (!userId || !spaceId) {
    return null;
  }

  return CommunityMembership.findOne({
    spaceId,
    userId: userIdOf(userId),
  });
};

const hasActiveMembership = async (userId, spaceId) => {
  const membership = await getMembership(userId, spaceId);
  return membership?.status === "active" && !activeRestriction(membership.suspendedUntil) ? membership : null;
};

const canViewSpace = async (userId, space) => {
  if (!space) {
    return false;
  }

  if (isSpaceOwner(userId, space)) {
    return true;
  }

  const membership = await getMembership(userId, space._id || space.id);

  if (membership?.status === "banned" || activeRestriction(membership?.suspendedUntil)) {
    return false;
  }

  if (space.visibility === "public") {
    return true;
  }

  return membership?.status === "active";
};

const canCreateThread = async (userId, space) => {
  if (!userId || !space) {
    return false;
  }

  if (isSpaceOwner(userId, space)) {
    return true;
  }

  const membership = await getMembership(userId, space._id || space.id);
  if (activeRestriction(membership?.mutedUntil) || activeRestriction(membership?.suspendedUntil)) return false;
  return membership?.status === "active" ||
    (!membership && space.visibility === "public" && space.joinMode === "open");
};

const canModerateSpace = async (userId, space) => {
  if (!userId || !space) {
    return false;
  }

  if (isSpaceOwner(userId, space)) {
    return true;
  }

  const membership = await hasActiveMembership(userId, space._id || space.id);
  return ["admin", "moderator"].includes(membership?.role);
};

const canManageMembers = async (userId, space) => {
  if (!userId || !space) {
    return false;
  }

  if (isSpaceOwner(userId, space)) {
    return true;
  }

  const membership = await hasActiveMembership(userId, space._id || space.id);
  return membership?.role === "admin";
};

const canManageSpaceSettings = async (userId, space) => {
  if (!userId || !space) {
    return false;
  }

  if (isSpaceOwner(userId, space)) {
    return true;
  }

  const membership = await hasActiveMembership(userId, space._id || space.id);
  return membership?.role === "admin";
};

const communityAuth = (req, res, next) => auth(req, res, (error) => {
  if (error) return next(error);
  if (!/^[a-f0-9]{24}$/i.test(req.user?._id || "")) return next(new UnauthorizedError("Authorization required"));
  return next();
});

const optionalAuth = (req, res, next) => req.headers.authorization ? communityAuth(req, res, next) : next();

const requireSpaceViewAccess = (spaceResolver) => async (req, res, next) => {
  try {
    const space = await spaceResolver(req);

    if (!(await canViewSpace(req.user, space))) {
      if (!req.user) {
        throw new UnauthorizedError("Authorization required");
      }

      throw new ForbiddenError("You do not have access to this private space");
    }

    req.communitySpace = space;
    return next();
  } catch (err) {
    return next(err);
  }
};

const requireSpacePostAccess = (spaceResolver) => async (req, res, next) => {
  try {
    const space = await spaceResolver(req);

    if (!req.user) {
      throw new UnauthorizedError("Authorization required");
    }

    if (!(await canCreateThread(req.user, space))) {
      throw new ForbiddenError("You do not have permission to post in this space");
    }

    req.communitySpace = space;
    return next();
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  activeRestriction,
  communityAuth,
  canCreateThread,
  canManageMembers,
  canManageSpaceSettings,
  canModerateSpace,
  canViewSpace,
  getMembership,
  hasActiveMembership,
  isSpaceOwner,
  optionalAuth,
  requireSpaceViewAccess,
  requireSpacePostAccess,
};
