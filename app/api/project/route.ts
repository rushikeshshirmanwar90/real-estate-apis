import { clientAccessError, recordAccessError } from "@/lib/auth/session";
import { Projects } from "@/lib/models/Project";
import connect from "@/lib/db";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { errorResponse, successResponse } from "@/lib/utils/api-response";
import { isValidObjectId } from "@/lib/utils/validation";
import { checkValidClient, authStatus, type Session } from "@/lib/auth";

import { logger } from "@/lib/utils/logger";
import { requireValidClient } from "@/lib/utils/client-validation";
import { logActivity, extractUserInfo } from "@/lib/utils/activity-logger";
import { safeRedisOperation  } from "@/lib/redis";
import { stripUsedUpBatches } from "@/lib/services/materialStock";
import { 
  safeRedisGetCache, 
  safeRedisSetCache, 
  invalidateCachePattern,
  safeRedisDelCache,
  safeRedisKeysCache 
} from "@/lib/utils/redis-helpers";


export const GET = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const clientId = searchParams.get("clientId");
    const staffId = searchParams.get("staffId"); // Add staffId parameter for filtering
    const userRole = searchParams.get("userRole") || 'admin'; // Get user role for filtering
    const excludeMaterials = searchParams.get("excludeMaterials") === "true"; // ✅ NEW: Option to exclude materials

    if (!clientId) {
      return errorResponse("Client ID is required", 400);
    }

    if (!isValidObjectId(clientId)) {
      return errorResponse("Invalid client ID format", 400);
    }
    const denied = clientAccessError(session, clientId)
      ?? (session.kind === "user" && session.userType === "staff" && staffId && staffId !== session.userId
        ? errorResponse("You can only view your own assigned projects", 403)
        : null);
    if (denied) return denied;

    // Validate staffId if provided
    if (staffId && !isValidObjectId(staffId)) {
      return errorResponse("Invalid staff ID format", 400);
    }

    await connect();

    // ✅ Validate client exists before fetching projects
    try {
      await requireValidClient(clientId);
    } catch (clientError) {
      if (clientError instanceof Error) {
        return errorResponse(clientError.message, 404);
      }
      return errorResponse("Client validation failed", 404);
    }

    // ✅ NEW: Build projection to exclude materials if requested
    const projection = excludeMaterials ? {
      MaterialAvailable: 0,
      MaterialUsed: 0
    } : {};

    if (id) {
      if (!isValidObjectId(id)) {
        return errorResponse("Invalid project ID format", 400);
      }

      // Check cache for single project
      let cacheValue = await safeRedisOperation(
        async () => await safeRedisGetCache(`project:${id}`),
        null
      );
      if (cacheValue) {
        cacheValue = JSON.parse(cacheValue);
        return successResponse(stripUsedUpBatches(cacheValue), "Project retrieved successfully (cached)");
      }

      // Build query for single project
      const projectQuery: any = {
        _id: new Types.ObjectId(id),
        clientId: new Types.ObjectId(clientId),
      };

      // If staffId is provided, filter by assigned staff
      if (staffId) {
        projectQuery["assignedStaff._id"] = staffId;
      }

      const project = await Projects.findOne(projectQuery, projection).lean();

      if (!project) {
        return errorResponse("Project not found or not assigned to this staff member", 404);
      }

      // Project found and accessible
      // Cache the project with 24-hour expiration
      await safeRedisOperation(
        async () => await safeRedisSetCache(`project:${id}`, JSON.stringify(project), 'EX', 86400),
        null
      );

      return successResponse(stripUsedUpBatches(project), "Project retrieved successfully");
    }

    // Check cache for projects list
    const cacheKey = `projects:${clientId}${staffId ? `:staff:${staffId}` : ''}${excludeMaterials ? ':noMaterials' : ''}:${userRole}`;
    let cacheValue = await safeRedisOperation(
      async () => await safeRedisGetCache(cacheKey),
      null
    );
    if (cacheValue) {
      cacheValue = JSON.parse(cacheValue);
      return successResponse(stripUsedUpBatches(cacheValue), `Retrieved ${Array.isArray(cacheValue) ? cacheValue.length : 0} project(s) successfully (cached)`);
    }

    // Build query for multiple projects
    const projectsQuery: any = { clientId: new Types.ObjectId(clientId) };

    // If staffId is provided, filter by assigned staff
    if (staffId) {
      projectsQuery["assignedStaff._id"] = staffId;
      console.log(`🔍 Filtering projects for staff ID: ${staffId}`);
    }

    let projects = await Projects.find(projectsQuery, projection)
      .sort({ createdAt: -1 })
      .lean();

    console.log(`📊 Returning ${projects.length} projects for clientId: ${clientId}${staffId ? `, staffId: ${staffId}` : ''}${excludeMaterials ? ' (materials excluded)' : ''}`);

    // Cache the projects list with 24-hour expiration
    await safeRedisOperation(
      async () => await safeRedisSetCache(cacheKey, JSON.stringify(projects), 'EX', 86400),
      null
    );

    return successResponse(
      stripUsedUpBatches(projects),
      `Retrieved ${projects.length} project(s) successfully${excludeMaterials ? ' (optimized - materials excluded)' : ''}`
    );
  } catch (error: unknown) {
    logger.error("Error fetching projects", error);
    return errorResponse("Failed to fetch projects", 500);
  }
};

export const POST = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();

    const body = await req.json();

    // Validate required fields
    if (!body.clientId) {
      return errorResponse("Client ID is required", 400);
    }

    if (!isValidObjectId(body.clientId)) {
      return errorResponse("Invalid client ID format", 400);
    }
    const denied = clientAccessError(session, body.clientId);
    if (denied) return denied;

    // ✅ Validate client exists before creating project
    try {
      await requireValidClient(body.clientId);
    } catch (clientError) {
      if (clientError instanceof Error) {
        return errorResponse(clientError.message, 404);
      }
      return errorResponse("Client validation failed", 404);
    }

    const formattedBody = {
      ...body,
      clientId: new Types.ObjectId(body.clientId),
    };

    const newProject = new Projects(formattedBody);
    await newProject.save();

    // ✅ SYNC STAFF ASSIGNMENTS: Add project to Staff model when assignedStaff is provided
    if (body.assignedStaff && Array.isArray(body.assignedStaff) && body.assignedStaff.length > 0) {
      try {
        console.log(`🔄 Syncing ${body.assignedStaff.length} staff assignments for new project ${newProject._id}`);
        
        // Import utility function
        const { addProjectToStaff } = await import("@/lib/utils/staffProjectUtils");

        // Add each assigned staff member to the Staff model
        for (const staff of body.assignedStaff) {
          try {
            console.log(`➕ Adding project to staff ${staff.fullName} (${staff._id})`);
            
            await addProjectToStaff(
              staff._id,
              newProject._id.toString(),
              newProject.name || newProject.projectName || 'Unknown Project',
              body.clientId,
              'Unknown Client', // We don't have client name in project creation data
              staff.monthlyPayment || 0
            );
            
            console.log(`✅ Successfully added project to staff ${staff.fullName}'s assignedProjects`);
          } catch (error) {
            console.error(`❌ Error adding project to staff ${staff.fullName}:`, error);
            // Continue with other staff members even if one fails
          }
        }

        console.log(`✅ Staff synchronization completed for new project ${newProject._id}`);
      } catch (error) {
        console.error(`❌ Error during staff synchronization for new project ${newProject._id}:`, error);
        // Don't fail the project creation if staff sync fails, but log the error
        logger.error("Staff synchronization failed during project creation", { 
          projectId: newProject._id, 
          error: error 
        });
      }
    }

    // ✅ Log activity for project creation
    const userInfo = extractUserInfo(req, body);
    if (userInfo) {
      await logActivity({
        user: userInfo,
        clientId: body.clientId,
        projectId: newProject._id.toString(),
        projectName: newProject.projectName || newProject.name || 'Unnamed Project',
        activityType: "project_created",
        category: "project",
        action: "create",
        description: `Created new project: ${newProject.projectName || newProject.name || 'Unnamed Project'}`,
        message: `Project created successfully with ID: ${newProject._id}`,
        metadata: {
          projectData: {
            name: newProject.projectName || newProject.name,
            location: newProject.location,
            type: newProject.type
          }
        }
      });
    } else {
      console.log('⚠️ No user info available for activity logging - skipping activity log');
    }

    // ✅ Invalidate cache after creating new project
    await safeRedisOperation(async () => {
      const keys = await safeRedisKeysCache(`projects:${body.clientId}*`);
      if (keys.length > 0) {
        await safeRedisDelCache(...keys);
      }
    }, null);

    return successResponse(newProject, "Project created successfully", 201);
  } catch (error: unknown) {
    logger.error("Error creating project", error);

    if (
      error &&
      typeof error === "object" &&
      "name" in error &&
      error.name === "ValidationError"
    ) {
      return errorResponse("Validation failed", 400, error);
    }

    return errorResponse("Failed to create project", 500);
  }
};

// DELETE and PUT methods moved to /api/project/[id]/route.ts for proper dynamic routing

export const PATCH = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const body = await req.json();
    const { id, isCompleted, clientId, staffId } = body;

    // Validation
    if (!id || typeof isCompleted !== 'boolean') {
      return errorResponse("Missing required fields: id, isCompleted", 400);
    }

    if (!isValidObjectId(id)) {
      return errorResponse("Invalid project ID format", 400);
    }
    const denied = await recordAccessError(session, Projects, id);
    if (denied) return denied;

    const updatedProject = await Projects.findByIdAndUpdate(
      id,
      { isCompleted },
      { new: true }
    );

    if (!updatedProject) {
      return errorResponse("Project not found", 404);
    }

    // Log activity
    const userInfo = extractUserInfo(req, body);
    if (userInfo) {
      try {
        await logActivity({
          user: userInfo,
          clientId: clientId || 'unknown',
          projectId: id,
          activityType: 'other',
          category: 'project',
          action: 'update',
          description: `Project ${isCompleted ? 'marked as completed' : 'reopened'}`,
          metadata: {
            previousStatus: !isCompleted,
            newStatus: isCompleted,
            itemType: 'project',
            itemId: id
          }
        });
      } catch (logError) {
        console.error('Failed to log project completion activity:', logError);
        // Don't fail the request if logging fails
      }
    }

    // ✅ Invalidate cache after updating project
    await safeRedisOperation(async () => {
      await safeRedisDelCache(`project:${id}`);
      const keys = await safeRedisKeysCache(`projects:*`);
      if (keys.length > 0) {
        await safeRedisDelCache(...keys);
      }
    }, null);

    return successResponse(
      updatedProject,
      "Project completion status updated successfully"
    );

  } catch (error) {
    console.error('Error updating project completion status:', error);
    return errorResponse("Failed to update project completion status", 500);
  }
};
