import { AssociationEquipment, EquipmentSettings, EquipmentInventory, EquipmentLoan, EquipmentPurchase, EquipmentReminder } from '../models/equipment.js';
import mongoose from 'mongoose';
import { LineIdentity, LineFlow } from '../models/lineIdentity.js';
import { PasskeyAccount, PasskeyCredential, PasskeyFlow } from '../models/passkey.js';
import { MfaCredential, MfaEvent } from '../models/mfaCredential.js';
import { PrivacyAccessLog } from '../models/privacyAccessLog.js';
import { SiteSecuritySettings } from '../models/siteSecuritySettings.js';
import { StripeConnection } from '../models/stripeConnection.js';
import { FeeCheckout, StripeWebhookEvent } from '../models/feeCheckout.js';
import { mongoSecurityOptions } from '../config/security.js';
import { RATE_LIMIT_COLLECTION } from '../middleware/authRateLimit.js';
import { Household, HouseholdMember } from '../models/organization.js';

const ensureHouseholdMemberUserIndex = async () => {
  const collection = HouseholdMember.collection;
  const indexName = 'association_1_household_1_user_1';
  let indexes = [];
  try { indexes = await collection.indexes(); } catch (error) {
    if (error?.code !== 26) throw error;
  }
  const existing = indexes.find((index) => index.name === indexName);
  if (existing && !existing.partialFilterExpression) {
    try { await collection.dropIndex(indexName); } catch (error) {
      if (error?.code !== 27) throw error;
    }
  }
  await collection.createIndex(
    { association: 1, household: 1, user: 1 },
    { name: indexName, unique: true, partialFilterExpression: { user: { $type: 'objectId' } } }
  );
};

const ensureHouseholdRepresentativeIndex = async () => {
  const collection = Household.collection;
  const indexName = 'association_1_representative_1';
  let indexes = [];
  try { indexes = await collection.indexes(); } catch (error) {
    if (error?.code !== 26) throw error;
  }
  const legacyIndexes = indexes.filter((index) => index.name !== '_id_' && index.key?.association === 1 && index.key?.representative === 1);
  for (const legacyIndex of legacyIndexes) {
    const isCorrect = legacyIndex.name === indexName
      && legacyIndex.unique
      && JSON.stringify(legacyIndex.partialFilterExpression) === JSON.stringify({ representative: { $type: 'objectId' } });
    if (isCorrect) continue;
    try { await collection.dropIndex(legacyIndex.name); } catch (error) {
      if (error?.code !== 27) throw error;
    }
  }
  await collection.createIndex(
    { association: 1, representative: 1 },
    { name: indexName, unique: true, partialFilterExpression: { representative: { $type: 'objectId' } } }
  );
};

export const connectDatabase = async (mongoUri, nodeEnv = 'development', mongoOptions = {}) => {
  const secureOptions = mongoSecurityOptions(mongoUri, nodeEnv, { caFile: mongoOptions.tlsCAFile, allowedHosts: process.env.MONGODB_ALLOWED_HOSTS });
  mongoose.set('autoIndex', nodeEnv !== 'production');
  await mongoose.connect(mongoUri, { ...mongoOptions, ...secureOptions, connectTimeoutMS: 10000, serverSelectionTimeoutMS: 10000 });
  await mongoose.connection.collection(RATE_LIMIT_COLLECTION).createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'auth_rate_limit_expiry' });
  // Household members do not need a shared login account. Upgrade the former
  // required-user index so multiple account-less family members can coexist.
  await ensureHouseholdMemberUserIndex();
  // Existing installations may still have a non-sparse unique index, which
  // treats every unregistered household's null representative as a duplicate.
  await ensureHouseholdRepresentativeIndex();
  // Create MFA, privacy audit, equipment and online fee payment collections/indexes
  // even when production disables automatic indexes. Stripe webhook idempotency
  // and the one-open-checkout rule depend on these unique indexes.
  const indexedModels = [LineIdentity, LineFlow, PasskeyAccount, PasskeyCredential, PasskeyFlow, MfaCredential, MfaEvent, PrivacyAccessLog, SiteSecuritySettings, AssociationEquipment, EquipmentSettings, EquipmentInventory, EquipmentLoan, EquipmentPurchase, EquipmentReminder, StripeConnection, FeeCheckout, StripeWebhookEvent];
  for (const model of indexedModels) {
    await model.createCollection();
    await model.createIndexes();
  }
  return mongoose.connection;
};

export const disconnectDatabase = () => mongoose.disconnect();
