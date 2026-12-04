const cors = require("cors");
const { trustedRequest } = require("../../modules/auth/session");

// Compatibility clients can use Authorization headers across origins.
// Browsers can send credentials only from an exact trusted application origin.
module.exports = cors((req, done) => done(null, { origin: true, credentials: trustedRequest(req) }));
