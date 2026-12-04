const Project = require("../projects/model");
const { roleFor } = require("../access");
const ConflictError = require("../../../core/errors/conflict-error");
const NotFoundError = require("../../../core/errors/not-found-error");

async function acceptanceTransaction(req, callback) {
  return Project.db.transaction(async session => {
    // Serialize against membership changes, including revocation during the request.
    const project = await Project.findOneAndUpdate(
      { _id: req.project._id }, { $inc: { verificationFence: 1 } },
      { session, timestamps: false },
    ).lean();
    const role = project && roleFor(project, req.user._id);
    if (!role) throw new NotFoundError("Project not found");
    if (project.archivedAt) throw new ConflictError("Restore this project before making changes.");
    return callback(session, project, role);
  });
}

module.exports = acceptanceTransaction;
