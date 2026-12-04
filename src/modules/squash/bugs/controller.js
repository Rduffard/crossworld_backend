const Bug = require("./model");
const Project = require("../projects/model");
const { access, projectFilter, roleFor } = require("../access");
const BadRequestError = require("../../../core/errors/bad-request-error");

async function getBugs(req, res) {
  const actor = req.user._id;
  const { projectId } = req.query;
  let ids;
  if (projectId) {
    await access(projectId, actor);
    ids = [projectId];
  } else {
    const projects = await Project.find(projectFilter(actor)).select("owner members memberRoles").lean();
    ids = projects.filter(project => roleFor(project, actor)).map(project => project._id);
  }
  res.send(await Bug.find({ projectId: { $in: ids } }).select("-quality.history").sort({ updatedAt: -1 }).lean());
}

async function createBug(req, res) {
  const { title, description = "", status, priority, projectId, assignee = null } = req.body;
  await access(projectId, req.user._id, "createDefect");
  if (status && status !== "open") throw new BadRequestError("Create defects in Open and use the quality workflow to transition them.");
  const bug = await Bug.create({ title, description, status: "open", priority, projectId, reporter: req.user._id, assignee });
  res.status(201).send(bug);
}

module.exports = { getBugs, createBug };
