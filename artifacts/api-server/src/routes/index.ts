import { Router, type IRouter } from "express";
import healthRouter from "./health";
import usersRouter from "./users";
import bomRouter from "./bom";
import bomComprehensiveRouter from "./bom-comprehensive";
import sessionsRouter from "./sessions";
import analyticsRouter from "./analytics";
import feedersRouter from "./feeders";
import componentsRouter from "./components";
import traceabilityRouter from "./traceability";
import auditRouter from "./audit";
import testRouter from "./test";
import trashRouter from "./trash";
import dashboardRouter from "./dashboard";
import timestampRouter from "./timestamp";
import reportsRouter from "./reports";
import verificationRouter from "./verification";
import authRouter from "./auth";
import notificationsRouter from "./notifications";
import approversRouter from "./approvers";
import qaRejectionsRouter from "./qa-rejections";
import mastersRouter from "./masters";
import documentControlRouter from "./document-control";
import inspectionLogRouter from "./inspection-log";
import bypassRouter from "./bypass";
import reelsRouter from "./reels";
import reportOutputRouter from "./report-output";
import linesRouter from "./lines";
import programsRouter from "./programs";
import deviationsRouter from "./deviations";
import verificationSettingsRouter from "./verification-settings";
import operatorRouter from "./operator";


const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(usersRouter);
router.use(bomRouter);
router.use(bomComprehensiveRouter);
router.use(sessionsRouter);
router.use(analyticsRouter);
router.use(feedersRouter);
router.use(componentsRouter);
router.use(traceabilityRouter);
router.use(auditRouter);
// Test-only seeding routes. They mutate the database and carry no auth of any kind, and they were
// mounted unconditionally — so a client build served /api/test/seed and /api/test/clear to anyone
// who could reach the API. The device allow-list is network POSITION, not identity, so that is
// anyone on the shop-floor LAN with a script and one header.
//
// Mounted only on an EXPLICIT development/test value, never on "not production": NODE_ENV is not a
// required env var (see lib/validateEnv.ts), so an unset value on a client box would otherwise mount
// the seeding routes — fail-open, which is the wrong way round for a route that clears tables.
//
// The file is deliberately NOT pruned from the release: package-release.sh packages the source and
// the client builds it, and `index.ts` imports this router statically, so deleting the file would
// break every install. `*.test.ts` does not match `test.ts`, and it is a live router, not a suite —
// worth knowing, because the glob looks like it covers it.
if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") {
  router.use(testRouter);
}
router.use(trashRouter);
router.use(dashboardRouter);
router.use(timestampRouter);
router.use(reportsRouter);
router.use(verificationRouter);
router.use(notificationsRouter);
router.use(approversRouter);
router.use(qaRejectionsRouter);
router.use(mastersRouter);
router.use(documentControlRouter);
router.use(inspectionLogRouter);
router.use(bypassRouter);
router.use(reelsRouter);
router.use(reportOutputRouter);
router.use(linesRouter);
router.use(programsRouter);
router.use(deviationsRouter);
router.use(verificationSettingsRouter);
router.use(operatorRouter);


export default router;
