import { publicSeoRouter } from './routes/publicSeo.js';
import { attendancePollsRouter } from './routes/attendancePolls.js';
import { districtMapPresentation } from './lib/districtMap.js';
import { mobileCommunityInfoRouter } from './routes/mobileCommunityInfo.js';
import { mobileHouseholdsRouter } from './routes/mobileHouseholds.js';
import { apnsDevicesRouter } from './routes/apnsDevices.js';
import { androidPushDevicesRouter } from './routes/androidPushDevices.js';
import { faqsRouter } from './routes/faqs.js';
import { locationLinksRouter } from './routes/locationLinks.js';
import { disasterInformationRouter } from './routes/disasterInformation.js';
import { sheltersRouter } from './routes/shelters.js';
import { safetyRouter } from './routes/safety.js';
import { alertLevelsRouter } from './routes/alertLevels.js';
import { profileImagesRouter } from './routes/profileImages.js';
import { createLineLoginService, lineLoginConfig } from './services/lineLoginService.js';
import { createLineLoginRouter, enforceLineSession } from './routes/lineLogin.js';
import { createPasskeyService, passkeyConfig } from './services/passkeyService.js';
import { createPasskeyRouter, enforcePasskeySession } from './routes/passkeys.js';
import { requireEnabledAssociationFeature } from './middleware/associationFeatures.js';
import { goodPlacesRouter } from './routes/goodPlaces.js';
import { mobileGoodPlacesRouter } from './routes/mobileGoodPlaces.js';
import { mobileDisasterRouter } from './routes/disasterInformation.js';
import { mobileEventManagementRouter } from './routes/mobileEventManagement.js';
import { mobileQuestionsRouter } from './routes/mobileQuestions.js';
import { mobileEventsRouter } from './routes/mobileEvents.js';
import { mobileGroupsRouter } from './routes/mobileGroups.js';
import { mobileJoinBenefitsRouter } from './routes/mobileJoinBenefits.js';
import { mobileEquipmentRouter } from './routes/mobileEquipment.js';
import { mobileFinanceRouter } from './routes/mobileFinance.js';
import { mobileInventoryRouter } from './routes/mobileInventory.js';
import { createMobileAccountSettingsRouter } from './routes/mobileAccountSettings.js';
import { mobileProfileRouter } from './routes/mobileProfile.js';
import { mobileAlertLevelsRouter } from './routes/mobileAlertLevels.js';
import { dangerReportsRouter } from './routes/dangerReports.js';
import { messageAttachmentsRouter } from './routes/messageAttachments.js';
import express from 'express';
import { legalRouter } from './routes/legal.js';
import { appPagesRouter } from './routes/appPages.js';
import { mfaEncryptionKey } from './config/mfa.js';
import { createMfaService } from './services/mfaService.js';
import { enforceAdminMfa } from './middleware/mfa.js';
import { mfaRouter } from './routes/mfa.js';
import { privacyAudit } from './middleware/privacyAudit.js';
import { privacyAuditRouter } from './routes/privacyAudit.js';
import { createSiteSecurityService, applySiteMfaPolicy } from './services/siteSecurityService.js';
import { siteSecurityRouter } from './routes/siteSecurity.js';
import { productionErrorResponses, applicationErrorHandler } from './middleware/errorResponses.js';
import { securityHeaders, enforceHttps } from './middleware/security.js';
import { createAuthRateLimiter, createMemoryRateStore, createMongoRateStore } from './middleware/authRateLimit.js';
import { mongoSecurityOptions } from './config/security.js';
import { systemContactsRouter } from './routes/systemContacts.js';
import { siteNoticesRouter } from './routes/siteNotices.js';
import { systemDataRouter } from './routes/systemData.js';
import { systemUsersRouter } from './routes/systemUsers.js';
import { systemAssociationsRouter } from './routes/systemAssociations.js';
import { createSystemBackupService, createKeyCheckers } from './services/systemBackupService.js';
import { siteNoticeStore, siteNoticeLocals } from './services/siteNoticeService.js';
import { documentsRouter } from './routes/documents.js';
import { equipmentRouter } from './routes/equipment.js';
import session from 'express-session';
import MongoStore from 'connect-mongo';
import passport from 'passport';
import mongoose from 'mongoose';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configurePassport } from './auth/passport.js';
import { authRouter } from './routes/auth.js';
import { associationsRouter } from './routes/associations.js';
import { disclosureRouter } from './routes/disclosure.js';
import { webRouter } from './routes/web.js';
import { managementRouter } from './routes/management.js';
import { householdsRouter } from './routes/households.js';
import { householdInvitationsRouter } from './routes/householdInvitations.js';
import { withdrawalsRouter } from './routes/withdrawals.js';
import { questionBoxRouter } from './routes/questionBox.js';
import { officerAnnouncementsRouter } from './routes/officerAnnouncements.js';
import { officerNetworkRouter } from './routes/officerNetwork.js';
import { monthlyReportsRouter } from './routes/monthlyReports.js';
import { districtMessagesRouter } from './routes/districtMessages.js';
import { associationEventsRouter } from './routes/associationEvents.js';
import { associationGroupsRouter } from './routes/associationGroups.js';
import { associationFinanceRouter } from './routes/associationFinance.js';
import { notificationsRouter } from './routes/notifications.js';
import { stripeWebhooksRouter } from './routes/stripeWebhooks.js';
import { feePaymentsRouter } from './routes/feePayments.js';
import { feePublicRouter } from './routes/feePublic.js';

const dirname = path.dirname(fileURLToPath(import.meta.url));

export const createApp = ({ mongoUri, sessionSecret, nodeEnv = 'development', publicBaseUrl = process.env.PUBLIC_BASE_URL, trustProxy = nodeEnv === 'production' ? 1 : false, mongoOptions = {}, rateLimitStore, mfaService, mfaKey = process.env.MFA_ENCRYPTION_KEY, privacyAuditWriter, siteSecurityService, lineLoginService, passkeyService, systemBackupService }) => {
  const app = express();
  app.disable('x-powered-by');
  app.locals.publicBaseUrl = publicBaseUrl;
  app.set('env', nodeEnv);
  app.use(productionErrorResponses(nodeEnv));
  app.locals.siteSecurityService = siteSecurityService || createSiteSecurityService();
  const lineService = lineLoginService || createLineLoginService({ config: lineLoginConfig({ publicBaseUrl, nodeEnv }) });
  app.locals.lineLoginEnabled = lineService.enabled;
  const passkeys = passkeyService || createPasskeyService({ config: passkeyConfig({ publicBaseUrl, nodeEnv }) });
  app.locals.passkeyEnabled = passkeys.enabled;
  // システム管理「データ管理」。復元前に、この環境の暗号鍵でバックアップ内の暗号文を読めるか確かめる
  app.locals.systemBackupService = systemBackupService || createSystemBackupService({
    keyCheckers: () => createKeyCheckers({ mfaKey: mfaEncryptionKey(mfaKey, sessionSecret, nodeEnv) }),
    afterRestore: async () => siteNoticeStore.invalidate()
  });
  app.locals.mfaService = applySiteMfaPolicy(mfaService || createMfaService({ key: mfaEncryptionKey(mfaKey, sessionSecret, nodeEnv) }), app.locals.siteSecurityService);
  // Change the asset URL whenever the server starts (or when a release version
  // is provided) so browsers do not keep using stale CSS/JS assets.
  app.locals.districtMapPresentation = districtMapPresentation;
  app.locals.assetVersion = process.env.RELEASE_VERSION || String(Date.now());
  app.set('trust proxy', trustProxy);
  const secureMongoOptions = { ...mongoOptions, ...mongoSecurityOptions(mongoUri, nodeEnv, { caFile: mongoOptions.tlsCAFile, allowedHosts: process.env.MONGODB_ALLOWED_HOSTS }) };
  app.use(securityHeaders(nodeEnv));
  app.use(enforceHttps(nodeEnv, publicBaseUrl));
  app.use((_req, res, next) => { res.locals.currentUser = null; res.locals.showNotificationPrompt = false; next(); });
  // Stripe の Webhook は署名検証に加工前の本文を使うため、JSON の解析・セッションより前に受ける
  app.use('/', stripeWebhooksRouter);
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: false }));
  const limiterStore = rateLimitStore || (nodeEnv === 'production' ? createMongoRateStore() : createMemoryRateStore());
  app.use(createAuthRateLimiter({ store: limiterStore, secret: sessionSecret }));
  app.set('view engine', 'ejs');
  app.set('views', path.join(dirname, 'views'));
  app.use('/assets', express.static(path.join(dirname, 'public'), { maxAge: nodeEnv === 'production' ? '1d' : 0 }));
  app.get('/assets/vendor/html2canvas.min.js', (_req, res) => res.sendFile(path.join(dirname, '../node_modules/html2canvas/dist/html2canvas.min.js')));
  app.get('/assets/vendor/simplewebauthn.min.js', (_req, res) => res.sendFile(path.join(dirname, '../node_modules/@simplewebauthn/browser/dist/bundle/index.umd.min.js')));
  app.get('/health', (_req, res) => res.status(mongoose.connection.readyState === 1 ? 200 : 503).json({ ok: mongoose.connection.readyState === 1 }));
  // Public legal pages remain available without a session or MFA verification.
  app.use('/', legalRouter);
  // Public App Store promotion and support pages remain available without login.
  app.use('/', appPagesRouter);
  app.use('/', publicSeoRouter);
  // The server connects Mongoose before creating the app. Reuse that client so
  // session reads and application queries share the same monitored connection.
  const storeOptions = mongoose.connection.readyState === 1
    ? { clientPromise: Promise.resolve(mongoose.connection.getClient()) }
    : { mongoUrl: mongoUri, mongoOptions: secureMongoOptions };
  const sessionStore = MongoStore.create({ ...storeOptions, collectionName: 'chounaikai_sessions', touchAfter: 3600 });
  app.use(session({
    name: 'chounaikai.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: nodeEnv === 'production',
      maxAge: 1000 * 60 * 60 * 24 * 7
    }
  }));
  configurePassport(passport);
  app.use(passport.initialize());
  app.use(passport.session());
  app.use(enforceLineSession(lineService));
  app.use(enforcePasskeySession(passkeys));
  app.use((req, res, next) => {
    res.locals.currentUser = req.user || null;
    res.locals.showNotificationPrompt = Boolean(req.user && req.session.notificationPromptPending);
    next();
  });
  // サイト上部のお知らせ（システム管理者メニューで登録）
  app.use(siteNoticeLocals(siteNoticeStore));

  app.use(createAuthRateLimiter({ store: limiterStore, secret: sessionSecret, authenticated: true }));
  app.use(enforceAdminMfa(app.locals.mfaService));
  app.use(privacyAudit({ writer: privacyAuditWriter }));
  app.use('/mfa', mfaRouter);
  app.use('/api/auth/mfa', mfaRouter);
  app.use('/api/push-devices', apnsDevicesRouter);
  app.use('/api/android-push-devices', androidPushDevicesRouter);
  app.use('/api/notifications', notificationsRouter);
  app.use('/api/associations', mobileDisasterRouter);
  app.use('/api/associations', mobileEventsRouter);
  app.use('/api/associations/:associationId/groups', mobileGroupsRouter);
  app.use('/api/associations/:associationId/join-benefits', mobileJoinBenefitsRouter);
  app.use('/api/associations/:associationId/questions', mobileQuestionsRouter);
  app.use('/api/associations/:associationId/events/manage', mobileEventManagementRouter);
  app.use('/api/associations/:associationId/equipment', mobileEquipmentRouter);
  app.use('/api/associations/:associationId/finance', mobileFinanceRouter);
  app.use('/api/associations/:associationId/inventory', mobileInventoryRouter);
  app.use('/api/associations', mobileCommunityInfoRouter);
  app.use('/api/profile/households', mobileHouseholdsRouter);
  app.use('/api/profile', createMobileAccountSettingsRouter({ lineService, passkeys }));
  app.use('/api/profile', mobileProfileRouter);
  app.use('/api/associations/:associationId/alert-level', mobileAlertLevelsRouter);
  app.use('/api/associations/:associationId/good-places', mobileGoodPlacesRouter);
  app.use('/api/passkeys', createPasskeyRouter(passkeys));
  app.use(requireEnabledAssociationFeature);
  app.use('/', profileImagesRouter);
  app.use(async (req, res, next) => {
    if (req.path !== '/profile' || !req.user || !lineService.enabled) return next();
    try {
      res.set('Cache-Control', 'no-store');
      res.locals.lineLinked = await lineService.status(req.user._id);
      return next();
    } catch (error) { return next(error); }
  });
  app.use('/', webRouter);
  app.use('/', createLineLoginRouter(lineService));
  app.use('/', goodPlacesRouter);
  // Disclosure views need the navigation and flash locals initialized by webRouter.
  app.use('/', disclosureRouter);
  app.use('/', privacyAuditRouter);
  app.use('/', siteSecurityRouter);
  app.use('/', systemContactsRouter);
  app.use('/', siteNoticesRouter);
  app.use('/', systemDataRouter);
  app.use('/', systemUsersRouter);
  app.use('/', systemAssociationsRouter);
  app.use('/', faqsRouter);
  // ログイン不要の町内会費の公開ページ。ログイン必須の /associations 配下のルーターより前に置く
  app.use('/associations', feePublicRouter);
  app.use('/associations', messageAttachmentsRouter);
  app.use('/associations', attendancePollsRouter);
  app.use('/associations', associationEventsRouter);
  app.use('/associations', associationGroupsRouter);
  app.use('/associations', associationFinanceRouter);
  app.use('/', householdInvitationsRouter);
  app.use('/', withdrawalsRouter);
  app.use('/associations', dangerReportsRouter);
  app.use('/associations', safetyRouter);
  app.use('/associations', disasterInformationRouter);
  app.use('/associations', sheltersRouter);
  app.use('/associations', alertLevelsRouter);
  app.use('/associations', questionBoxRouter);
  app.use('/associations', monthlyReportsRouter);
  app.use('/associations', officerAnnouncementsRouter);
  app.use('/associations', officerNetworkRouter);
  app.use('/associations', districtMessagesRouter);
  app.use('/associations', locationLinksRouter);
  app.use('/associations', managementRouter);
  app.use('/associations', equipmentRouter);
  app.use('/associations', documentsRouter);
  app.use('/associations', householdsRouter);
  app.use('/associations', feePaymentsRouter);
  app.use('/api/auth', authRouter);
  app.use('/api/associations', associationsRouter);
  app.use((_req, _res, next) => next(Object.assign(new Error('not_found'), { status: 404 })));
  app.use(applicationErrorHandler(nodeEnv));
  return app;
};
