const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const driverSchema = new mongoose.Schema({
  driverId: { type: String, unique: true }, // Custom readable ID like WOG-1234
  name: { type: String, required: true },
  email: { type: String, unique: true, sparse: true },
  phone: { type: String, unique: true, sparse: true },
  password: { type: String },
  // Apple's `sub` claim — stable per Apple ID + this app, unlike email which
  // Apple only discloses on the very first authorization.
  appleId: { type: String, unique: true, sparse: true },
  dob: { type: Date },
  address: {
    line1: { type: String },
    city: { type: String },
    state: { type: String },
    country: { type: String },
    pinCode: { type: String }
  },
  license: {
    number: { type: String },
    validTill: { type: String },
    types: [{ type: String }]
  },
  documents: {
    aadharNumber: { type: String },
    panCardNumber: { type: String }
  },
  bankDetails: {
    accountHolderName: { type: String },
    bankName: { type: String },
    accountNumber: { type: String },
    ifscCode: { type: String },
    branchName: { type: String },
    accountType: { type: String }
  },
  profilePicture: { type: String },
  languages: [{ type: String }],
  rating: { type: Number, default: 0 },
  isVerified: { type: Boolean, default: false },
  kycStatus: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  kycRejectionReason: { type: String, default: '' },
  createdAt: { type: Date, default: Date.now },
  // Stamped fresh on every login/token-issuing action; embedded in the JWT
  // as `sid`. protect() rejects any token whose sid doesn't match this
  // current value, so logging in on a new device invalidates every other
  // device's session — enforces single-device login without needing a
  // server-side token blocklist.
  currentSessionId: { type: String },
  // Long-lived credential exchanged at POST /auth/refresh-token for a new
  // access token without re-entering a password/OTP. Rotated on every use
  // (the old value stops working), and cleared on logout.
  refreshToken: { type: String },
  refreshTokenExpiresAt: { type: Date },
  // Current device's FCM registration token — lets pushService send this
  // driver a real phone notification (trip assigned/cancelled) instead of
  // relying solely on the in-app notification list, which only updates
  // while the app is open and polling. Overwritten on every login/token
  // refresh (see driverController.registerFcmToken), so only the most
  // recently active device receives pushes, matching the single-device
  // session model above.
  fcmToken: { type: String },
}, { timestamps: true });

// Admin panel's listDrivers filters by kycStatus (or nothing, for "All") and
// sorts by updatedAt as a tiebreaker — without these, every list/count call
// is a full collection scan.
driverSchema.index({ kycStatus: 1, updatedAt: -1 });
driverSchema.index({ updatedAt: -1 });

// Helper to normalize phone numbers to 91xxxxxxxxxx format
driverSchema.statics.normalizePhone = function(phone) {
  if (!phone) return null;
  let cleanPhone = String(phone).replace(/\D/g, "");
  if (cleanPhone.length === 10) {
    cleanPhone = "91" + cleanPhone;
  }
  return cleanPhone;
};

// Pre-save hook to hash password and generate driverId if new
driverSchema.pre('save', async function() {
  // Normalize phone if modified
  if (this.isModified('phone') && this.phone) {
    this.phone = mongoose.model('Driver').normalizePhone(this.phone);
  }

  // Generate Custom User ID if it doesn't exist. Checked against existing
  // driverIds before assigning — a blind random pick with no check (the
  // previous behavior) starts colliding often enough to matter once the
  // driver count climbs into the hundreds, and each collision used to crash
  // the signup with a raw duplicate-key error. A residual race (two signups
  // picking the same id in the same instant) is still possible; that's
  // caught by the unique index and turned into a friendly retry message by
  // errorMiddleware.
  if (!this.driverId) {
    const Driver = mongoose.model('Driver');
    let candidateId;
    for (let attempts = 0; attempts < 5; attempts++) {
      const randomNum = Math.floor(10000 + Math.random() * 90000); // 5 digit random number
      candidateId = `WOG-DRV-${randomNum}`;
      const taken = await Driver.exists({ driverId: candidateId });
      if (!taken) break;
    }
    this.driverId = candidateId;
  }

  // Hash password only if modified
  if (!this.isModified('password')) {
    return;
  }

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
});

// Method to verify password match
driverSchema.methods.matchPassword = async function(enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

module.exports = mongoose.model('Driver', driverSchema);
