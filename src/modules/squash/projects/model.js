const mongoose = require("mongoose");
const { maxSlugLength, slugPattern, iconPattern, colorPattern } = require("./slug");

const projectSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      minlength: 2,
      maxlength: 80,
      trim: true,
    },

    description: {
      type: String,
      default: "",
      maxlength: 1000,
      trim: true,
    },

    slug: { type: String, required: true, maxlength: maxSlugLength, match: slugPattern },
    icon: { type: String, validate: value => value === "" || iconPattern.test(value) },
    color: { type: String, validate: value => value === "" || colorPattern.test(value) },

    // NEW — optional GitHub repo in format "owner/repo"
    repoFullName: {
      type: String,
      trim: true,
      validate: {
        validator: function (value) {
          // Allow empty / undefined
          if (!value) return true;

          // Basic format validation: owner/repo
          return /^[^/]+\/[^/]+$/.test(value);
        },
        message: "repoFullName must be in format 'owner/repo'",
      },
    },

    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "user",
      required: true,
    },

    archivedAt: Date,
    visibility: { type: String, enum: ["private", "public"], default: "private" },
    publicDemo: { type: mongoose.Schema.Types.Mixed, default: undefined },
    publicSummary: { type: String, maxlength: 1000, default: "" },
    memberRoles: { type: mongoose.Schema.Types.Mixed, default: undefined },
    verificationFence: Number,
    accessRevision: { type: Number, default: 0 },
    accessHistory: [{ _id: false, actor: mongoose.Schema.Types.ObjectId, member: mongoose.Schema.Types.ObjectId,
      from: String, to: String, action: String, at: Date }],
    members: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "user",
      },
    ],
  },
  { timestamps: true }
);

projectSchema.index({ slug: 1 }, { unique: true, partialFilterExpression: { slug: { $type: "string" } } });

module.exports = mongoose.model("squash_project", projectSchema);
