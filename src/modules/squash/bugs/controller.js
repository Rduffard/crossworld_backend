const Bug = require("./model");
const User = require("../../users/model");
const Project = require("../projects/model");
const { access, permit, projectFilter, roleFor } = require("../access");
const acceptanceTransaction = require("../work/transaction");
const BadRequestError = require("../../../core/errors/bad-request-error");

async function validateDefectAssignee(project, assignee) {
  if (assignee == null) return null;
  const user = ["owner", "worker"].includes(roleFor(project, assignee))
    ? await User.findById(assignee).select("name").lean()
    : null;
  if (!user) throw new BadRequestError("Choose an eligible project assignee or leave the defect unassigned.");
  return user;
}

async function getBugs(req, res) {
  const actor = req.user._id;
  const { projectId } = req.query;
  const projects = projectId ? [(await access(projectId, actor)).project] :
    (await Project.find(projectFilter(actor)).select("owner members memberRoles").lean())
      .filter(project => roleFor(project, actor));
  const byId = new Map(projects.map(project => [String(project._id), project]));
  const bugs = await Bug.find({ projectId: { $in: projects.map(project => project._id) } })
    .select("-quality.history").sort({ updatedAt: -1 }).lean();
  const visibleAssignee = bug => roleFor(byId.get(String(bug.projectId)), bug.assignee) ? bug.assignee : null;
  const assignees = bugs.map(visibleAssignee).filter(Boolean);
  const users = await User.find({ _id: { $in: assignees } }).select("name").lean();
  const names = new Map(users.map(user => [String(user._id), user.name]));
  res.send(bugs.map(bug => ({ ...bug, assigneeName: names.get(String(visibleAssignee(bug))) || null })));
}

async function createBug(req, res) {
  const { title, description = "", status, priority, projectId, assignee = null } = req.body;
  const { project } = await access(projectId, req.user._id, "createDefect");
  if (status && status !== "open") throw new BadRequestError("Create defects in Open and use the quality workflow to transition them.");
  const result = await acceptanceTransaction({ project, user: req.user }, async (session, fresh, role) => {
    permit(role, "createDefect");
    const assignedUser = await validateDefectAssignee(fresh, assignee);
    const [bug] = await Bug.create([{ title, description, status: "open", priority, projectId, reporter: req.user._id, assignee }], { session });
    return { ...bug.toObject(), assigneeName: assignedUser?.name || null };
  });
  res.status(201).send(result);
}

module.exports = { getBugs, createBug, validateDefectAssignee };
