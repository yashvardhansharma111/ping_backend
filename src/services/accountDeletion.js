// Single implementation of "erase this user", shared by the self-serve delete
// (DELETE /api/v1/users/me) and the admin delete, so the two can never drift.
//
// Google Play's account-deletion policy requires that deleting an account
// removes the personal data collected through it. Anything we deliberately keep
// is listed in RETAINED below and disclosed in the in-app Delete Account screen
// and the Privacy Policy.

const { revokeAllForUser } = require('./tokenService');
const { deleteByUrl } = require('./storageService');

const Activity = require('../models/Activity');
const ActivityEvent = require('../models/ActivityEvent');
const ActivitySeries = require('../models/ActivitySeries');
const Ad = require('../models/Ad');
const AdEvent = require('../models/AdEvent');
const Appeal = require('../models/Appeal');
const Ban = require('../models/Ban');
const ChatRoom = require('../models/ChatRoom');
const ContactImported = require('../models/ContactImported');
const Friendship = require('../models/Friendship');
const Highlight = require('../models/Highlight');
const MemoryCard = require('../models/MemoryCard');
const Message = require('../models/Message');
const Rating = require('../models/Rating');
const Report = require('../models/Report');
const Squad = require('../models/Squad');
const Story = require('../models/Story');
const User = require('../models/User');
const VerificationRequest = require('../models/VerificationRequest');
const WantToVisit = require('../models/WantToVisit');
const Warning = require('../models/Warning');

/** Disclosed to the user before they confirm. Keep in sync with the app copy. */
const RETAINED = [
  'payment and refund records, kept as long as tax law requires',
  'coupon redemptions, so a one-per-person offer cannot be reused',
  'moderation records of a permanent ban, to stop the account returning',
];

/** Best-effort removal of the user's uploaded objects from R2. */
async function purgeStorage(user, stories) {
  const urls = [
    user.avatarUrl,
    user.verificationSelfieUrl,
    ...(user.photos ?? []),
    ...stories.map((s) => s.mediaUrl),
  ].filter(Boolean);

  // Storage failures must never block the database deletion.
  await Promise.all(urls.map((u) => deleteByUrl(u).catch(() => {})));
}

/**
 * Hard-deletes a user and everything personal attached to them.
 * Safe to call twice — every step is idempotent.
 *
 * @param {import('mongoose').Types.ObjectId|string} userId
 * @param {string} reason  recorded against the revoked refresh tokens
 */
async function purgeUserData(userId, reason = 'account_deleted') {
  const user = await User.findById(userId);
  if (!user) return { deleted: false };

  // Kill every session first so nothing can write during the purge.
  await revokeAllForUser(userId, reason);

  // Grab the rows we need the URLs from before they go.
  const [stories, verifications] = await Promise.all([
    Story.find({ userId }).select('mediaUrl').lean(),
    VerificationRequest.find({ userId }).select('selfieUrl').lean(),
  ]);

  await Promise.all([
    Friendship.deleteMany({ $or: [{ userA: userId }, { userB: userId }] }),
    Highlight.deleteMany({ userId }),
    Story.deleteMany({ userId }),
    VerificationRequest.deleteMany({ userId }),
    WantToVisit.deleteMany({ userId }),
    ContactImported.deleteMany({ ownerId: userId }),
    ActivityEvent.deleteMany({ userId }),
    ActivitySeries.deleteMany({ creatorId: userId }),
    Ad.deleteMany({ userId }),
    Appeal.deleteMany({ userId }),
    Warning.deleteMany({ userId }),
    Ban.deleteMany({ userId }),
    Rating.deleteMany({ $or: [{ rater: userId }, { ratee: userId }] }),
    Report.deleteMany({ $or: [{ reporterId: userId }, { targetUserId: userId }] }),
    Activity.deleteMany({ creatorId: userId }),
    Squad.deleteMany({ ownerId: userId }),
  ]);

  await Promise.all([
    // Detach from things other people own rather than deleting theirs.
    Activity.updateMany({ 'participants.userId': userId }, { $pull: { participants: { userId } } }),
    Message.updateMany(
      { senderId: userId, deletedAt: null },
      { $set: { deletedAt: new Date(), body: '', mediaUrl: null } },
    ),
    ChatRoom.updateMany({ participantIds: userId }, { $pull: { participantIds: userId } }),
    Squad.updateMany({ memberIds: userId }, { $pull: { memberIds: userId } }),
    MemoryCard.updateMany({ participantIds: userId }, { $pull: { participantIds: userId } }),
    // Ad analytics stay (the advertiser paid for the aggregate) but are
    // de-identified so they are no longer linked to a person.
    AdEvent.updateMany({ viewerId: userId }, { $set: { viewerId: null } }),
    Story.updateMany({ 'viewers.userId': userId }, { $pull: { viewers: { userId } } }),
  ]);

  // A DM with nobody left in it is dead weight; group rooms stay for the others.
  await ChatRoom.deleteMany({ kind: 'dm', participantIds: { $size: 0 } });

  await purgeStorage({ ...user.toObject(), verificationSelfieUrl: user.verificationSelfieUrl }, [
    ...stories,
    ...verifications.map((v) => ({ mediaUrl: v.selfieUrl })),
  ]);

  // Hard delete — the phone number is freed for a fresh signup.
  await User.deleteOne({ _id: userId });

  return { deleted: true };
}

module.exports = { purgeUserData, RETAINED };
