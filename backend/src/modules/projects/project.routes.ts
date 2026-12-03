import { Router } from "express";
import { projectController } from "./project.controller.js";

// Mounted under /workspaces/:workspaceId/projects, behind the workspace
// router's `authenticate`. Membership is checked per operation in
// project.service.
export const projectRouter = Router({ mergeParams: true });

projectRouter.get("/", projectController.list);
projectRouter.post("/", projectController.register);
projectRouter.get("/:projectId", projectController.get);
