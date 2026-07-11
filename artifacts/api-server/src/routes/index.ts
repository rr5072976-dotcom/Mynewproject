import { Router, type IRouter } from "express";
import healthRouter from "./health";
import gmailRouter from "./gmail";
import authRouter from "./auth";

const router: IRouter = Router();

router.use(healthRouter);
router.use("/auth", authRouter);
router.use("/gmail", gmailRouter);

export default router;
