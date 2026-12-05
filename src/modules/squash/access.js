const Project = require("./projects/model");
const ConflictError = require("../../core/errors/conflict-error");
const BadRequestError = require("../../core/errors/bad-request-error");
const NotFoundError = require("../../core/errors/not-found-error");
const ForbiddenError = require("../../core/errors/forbidden-error");

const memberRoles = ["worker", "qa", "viewer"];
const actions = {
  read: ["owner", ...memberRoles],
  administer: ["owner"],
  editProject: ["owner"],
  createWork: ["owner", "worker"],
  editWork: ["owner", "worker"],
  comment: ["owner", "worker", "qa"],
  evidence: ["owner", "worker", "qa"],
  createDefect: ["owner", "qa"],
  reviewDefect: ["owner", "qa"],
};

function projectFilter(actor) {
  return { $or: [{ owner: actor }, { members: actor }] };
}

function roleFor(project, actor) {
  if (!actor) return null;
  const id = String(actor);
  if (String(project.owner) === id) return "owner";
  if (!project.members.some(member => String(member) === id)) return null;
  const role = project.memberRoles?.[id];
  return role === undefined ? "worker" : memberRoles.includes(role) ? role : null;
}

function permit(role, action) {
  if (!actions[action]?.includes(role)) throw new ForbiddenError("Your project role does not permit this action.");
}

async function access(projectId, actor, action = "read", unavailable = "Project not found") {
  if (!/^[0-9a-f]{24}$/i.test(String(projectId))) throw new BadRequestError("Invalid project identifier");
  const project = await Project.findOne({ _id: projectId, ...projectFilter(actor) })
    .select("-accessHistory").lean();
  const role = project && roleFor(project, actor);
  if (!role) throw new NotFoundError(unavailable);
  permit(role, action);
  if (project.archivedAt && ["editProject", "createDefect", "comment", "evidence", "createWork", "editWork", "reviewDefect"].includes(action)) {
    throw new ConflictError("Restore this project before making changes.");
  }
  return { project, role };
}

function expose(project, actor) {
  const role = roleFor(project, actor);
  const { _id, name, description, slug, icon, color, repoFullName, owner, members, createdAt, updatedAt, publicSummary } = project;
  return { _id, name, description, slug, icon, color, repoFullName, owner, members, createdAt, updatedAt,
    role, ...(project.archivedAt && { archivedAt: project.archivedAt }),
    ...(role === "owner" && project.publicDemo && { demoItemIds: project.publicDemo.itemIds }), visibility: project.visibility || "private", publicSummary: publicSummary || "" };
}

module.exports = { access, permit, roleFor, projectFilter, expose, memberRoles };
