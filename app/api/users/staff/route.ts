import { clientAccessError, projectAccessError, staffAccessError, superAdminOnlyError } from "@/lib/auth/session";
import { loadProtectedStaffFields, staffFieldsUpdate } from "@/lib/auth/contractorAccess";
import connect from "@/lib/db";
import { LoginUser } from "@/lib/models/Xsite/LoginUsers";
import { Staff } from "@/lib/models/users/Staff";
import { Projects } from "@/lib/models/Project";
import { Client } from "@/lib/models/super-admin/Client";
import { assignStaffToProject, removeStaffFromProject } from "@/lib/utils/staffProjectUtils";
import { NextRequest, NextResponse } from "next/server";
import { Types } from "mongoose";
import { errorResponse, successResponse } from "@/lib/models/utils/API";
import { requireValidClient } from "@/lib/utils/client-validation";
import { stripUsedUpBatches } from "@/lib/services/materialStock";
import { 
  safeRedisGetCache, 
  safeRedisSetCache, 
  safeRedisDelCache,
  safeRedisKeysCache 
} from "@/lib/utils/redis-helpers";

import { checkValidClient, authStatus, type Session } from "@/lib/auth";

// Helper function to validate MongoDB ObjectId
const isValidObjectId = (id: string): boolean => {
  return Types.ObjectId.isValid(id);
};

export const GET = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const email = searchParams.get("email");
    const clientId = searchParams.get("clientId");
    const getAllProjects = searchParams.get("getAllProjects"); // New parameter for staff users
    const skipCache = searchParams.get("skipCache"); // Skip cache parameter
    const denied = session.kind === "user" && email && email.toLowerCase() === session.email
      ? null
      : (clientId ? clientAccessError(session, clientId) : null)
        ?? (id ? await staffAccessError(session, id) : clientAccessError(session, clientId));
    if (denied) return denied;

    console.log('🔍 Staff API (users/staff) called with:', { id, email, clientId, getAllProjects, skipCache });

    // ✅ For staff users requesting all projects, clientId is optional
    // ✅ For email-based queries (login flow), clientId is optional
    // ✅ For other operations, clientId is required
    if (!email && !getAllProjects && !clientId) {
      console.log('❌ No clientId provided for non-email/non-getAllProjects query');
      return errorResponse("Client ID is required", 400);
    }

    // Validate clientId format if provided
    if (clientId && !Types.ObjectId.isValid(clientId)) {
      console.log('❌ Invalid clientId format:', clientId);
      return errorResponse("Invalid client ID format", 400);
    }

    // ✅ Validate client exists before fetching staff (only if clientId is provided)
    if (clientId) {
      try {
        await requireValidClient(clientId);
        console.log('✅ Client validation passed');
      } catch (clientError) {
        console.log('❌ Client validation failed:', clientError);
        if (clientError instanceof Error) {
          return errorResponse(clientError.message, 404);
        }
        return errorResponse("Client validation failed", 404);
      }
    }

    // Get specific staff by ID
    if (id) {
      if (!isValidObjectId(id)) {
        return errorResponse("Invalid staff ID format", 400);
      }

      // Check cache
      const cacheKey = getAllProjects === "true" ? `staff:${id}:allProjects` : `staff:${id}:client:${clientId}`;
      
      // Skip cache if requested
      if (skipCache !== "true") {
        const cachedData = await safeRedisGetCache(cacheKey);
    if (cachedData) {
      const cacheValue = JSON.parse(cachedData);
          console.log('📦 Returning cached staff data');
          return successResponse(stripUsedUpBatches(cacheValue), "Staff member retrieved successfully (cached)");
        }
      } else {
        console.log('⚡ Skipping cache - fetching fresh data');
      }

      // ✅ Handle getAllProjects parameter for staff users
      if (getAllProjects === "true") {
        console.log('🌟 Getting ALL projects for staff user:', id);
        
        // Find staff by ID without client restriction and populate clients
        const staffData = await Staff.findOne({ _id: id })
          .populate({
            path: 'assignedProjects.projectId',
            model: 'Projects',
            select: 'name _id address assignedStaff budget spent MaterialAvailable MaterialUsed section location type status createdAt updatedAt'
          })
          .populate({
            path: 'clients.clientId',
            model: 'Client',
            select: 'name companyName'
          });
        
        if (!staffData) {
          return errorResponse("Staff member not found", 404);
        }

        // Convert to object and transform assignedProjects to include ALL populated project data
        const staffObj = staffData.toObject();
        
        console.log('🔍 Raw staff data from DB:', {
          _id: staffObj._id,
          firstName: staffObj.firstName,
          lastName: staffObj.lastName,
          assignedProjectsCount: staffObj.assignedProjects?.length || 0,
          clientsCount: staffObj.clients?.length || 0
        });
        
        // Transform ALL assignedProjects to include populated project data (no clientId filtering)
        if (staffObj.assignedProjects && staffObj.assignedProjects.length > 0) {
          console.log('🔍 Raw assignedProjects from DB:', JSON.stringify(staffObj.assignedProjects, null, 2));
          console.log('🔍 Staff clients array:', JSON.stringify(staffObj.clients, null, 2));
          
          staffObj.assignedProjects = staffObj.assignedProjects.map((assignment: any, index: number) => {
            console.log(`🔍 Processing assignment ${index}:`, {
              projectId: assignment.projectId?._id,
              projectName: assignment.projectName,
              clientId: assignment.clientId,
              clientName: assignment.clientName,
              hasProjectData: !!assignment.projectId,
              assignedAt: assignment.assignedAt
            });
            
            // Check if clientName is missing and try to get it from populated clients array
            let finalClientName = assignment.clientName;
            if (!finalClientName || finalClientName === 'Unknown Client') {
              console.log('⚠️ ClientName missing or unknown, trying to find from populated clients array...');
              
              // Try to find client name from staff's populated clients array
              const clientInfo = staffObj.clients?.find((client: any) => {
                const clientId = client.clientId._id || client.clientId;
                return clientId.toString() === assignment.clientId.toString();
              });
              
              if (clientInfo && clientInfo.clientId) {
                // Get name from populated client data
                finalClientName = clientInfo.clientId.name || clientInfo.clientId.companyName || clientInfo.clientName || 'Unknown Client';
                console.log('✅ Found clientName from populated clients array:', finalClientName);
              } else {
                console.log('❌ Could not find clientName in populated clients array either');
                // Keep as 'Unknown Client' - we'll fix this with the sync function
                finalClientName = 'Unknown Client';
              }
            }
            
            return {
              ...assignment,
              clientName: finalClientName, // Use the resolved client name
              projectData: assignment.projectId // This will contain the populated project data
            };
          });
          
          console.log(`✅ Returning ${staffObj.assignedProjects.length} projects from ALL clients for staff user`);
          console.log('🔍 Final assignment structure:', JSON.stringify(staffObj.assignedProjects[0], null, 2));
          
          // ✅ ADD LICENSE STATUS TO PROJECTS FOR STAFF USERS
          console.log('🔐 Adding license status to staff projects...');
          
          // Extract project data from assignments
          const projectsToCheck = staffObj.assignedProjects
            .map((assignment: any) => {
              const projectData = assignment.projectData || assignment.projectId;
              if (projectData && projectData._id) {
                return {
                  ...projectData,
                  clientId: assignment.clientId, // Ensure clientId is included
                  clientName: assignment.clientName
                };
              }
              return null;
            })
            .filter((project: any) => project !== null);
          
          console.log('✅ Projects loaded for staff');
        } else {
          console.log('⚠️ Staff has no assigned projects');
        }
        
        // Cache the staff data with 24-hour expiration
        await safeRedisSetCache(cacheKey, JSON.stringify(staffObj), 'EX', 86400);
        
        return successResponse(stripUsedUpBatches(staffObj), "Staff member retrieved successfully with all projects");
      }

      // ✅ Original logic: Find staff by ID and check if they're assigned to the specified client
      const staffData = await Staff.findOne({ 
        _id: id,
        'clients.clientId': clientId // Check if staff is assigned to this client
      }).populate({
        path: 'assignedProjects.projectId',
        model: 'Projects',
        select: 'name _id address assignedStaff budget spent MaterialAvailable MaterialUsed section location type status createdAt updatedAt'
      });
      
      if (!staffData) {
        return errorResponse("Staff member not found or not assigned to this client", 404);
      }

      // Convert to object and transform assignedProjects to include full project data
      const staffObj = staffData.toObject();
      
      // Filter assignedProjects by clientId and transform to include populated project data
      if (staffObj.assignedProjects && staffObj.assignedProjects.length > 0) {
        staffObj.assignedProjects = staffObj.assignedProjects
          .filter((assignment: any) => assignment.clientId.toString() === clientId)
          .map((assignment: any) => ({
            ...assignment,
            projectData: assignment.projectId // This will contain the populated project data
          }));
      }
      
      return successResponse(stripUsedUpBatches(staffObj), "Staff member retrieved successfully");
    }

    // Get specific staff by email
    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return errorResponse("Invalid email format", 400);
      }

      // Check cache
      const cacheKey = `staff:email:${email}:client:${clientId}`;
      const cachedData = await safeRedisGetCache(cacheKey);
    if (cachedData) {
      const cacheValue = JSON.parse(cachedData);
        return successResponse(stripUsedUpBatches(cacheValue), "Staff member retrieved successfully (cached)");
      }

      // ✅ Find staff by email and check if they're assigned to the specified client
      const staffData = await Staff.findOne({ 
        email: email,
        'clients.clientId': clientId // Check if staff is assigned to this client
      }).populate({
        path: 'assignedProjects.projectId',
        model: 'Projects',
        select: 'name _id MaterialAvailable MaterialUsed section spent location type status createdAt updatedAt'
      });
      
      if (!staffData) {
        return errorResponse("Staff member not found with this email or not assigned to this client", 404);
      }

      // Convert to object and transform assignedProjects
      const staffObj = staffData.toObject();
      
      // Filter assignedProjects by clientId and transform to include populated project data
      if (staffObj.assignedProjects && staffObj.assignedProjects.length > 0) {
        staffObj.assignedProjects = staffObj.assignedProjects
          .filter((assignment: any) => assignment.clientId.toString() === clientId)
          .map((assignment: any) => ({
            ...assignment,
            projectData: assignment.projectId // This will contain the populated project data
          }));
      }
      
      return successResponse(stripUsedUpBatches(staffObj), "Staff member retrieved successfully");
    }

    // ✅ Get all staff members filtered by clientId
    console.log('🔍 Fetching all staff for clientId:', clientId);
    
    // Check cache
    const cacheKey = `staff:client:${clientId}:all`;
    const cachedData = await safeRedisGetCache(cacheKey);
    if (cachedData) {
      const cacheValue = JSON.parse(cachedData);
      return successResponse(cacheValue, `Retrieved ${Array.isArray(cacheValue) ? cacheValue.length : 0} staff member(s) successfully (cached)`);
    }
    
    const staffData = await Staff.find({ 'clients.clientId': clientId }).sort({ createdAt: -1 });
    console.log('📊 Found staff count:', staffData.length);

    // Populate assignedProjects for each staff member by querying Projects collection
    const staffWithProjects = await Promise.all(
      staffData.map(async (staff) => {
        try {
          // Find projects where this staff member is assigned
          const assignedProjects = await Projects.find(
            {
              "assignedStaff._id": staff._id.toString(),
              clientId: clientId // ✅ Also filter projects by clientId
            },
            { name: 1 } // Only get project names
          );

          // Extract project names
          const projectNames = assignedProjects.map(project => project.name);

          // Convert to plain object and add assignedProjects
          const staffObj = staff.toObject();
          staffObj.assignedProjects = projectNames;

          return staffObj;
        } catch (error) {
          console.error(`Error fetching projects for staff ${staff._id}:`, error);
          // Return staff with empty assignedProjects on error
          const staffObj = staff.toObject();
          staffObj.assignedProjects = [];
          return staffObj;
        }
      })
    );

    console.log('✅ Returning staff data:', staffWithProjects.length, 'items');
    
    // Cache the staff list with 24-hour expiration
    await safeRedisSetCache(cacheKey, JSON.stringify(staffWithProjects), 'EX', 86400);
    
    return successResponse(
      staffWithProjects,
      `Retrieved ${staffWithProjects.length} staff member(s) successfully`
    );
  } catch (error: unknown) {
    console.error("GET /users/staff error:", error);
    return errorResponse("Failed to fetch staff data", 500, error);
  }
};

export const POST = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const data = await req.json();
    const { searchParams } = new URL(req.url);
    const action = searchParams.get("action");
    if (action === "sync-client-names") {
      const denied = superAdminOnlyError(session);
      if (denied) return denied;
    }
    if (session.kind === "user") {
      const companies = [...(Array.isArray(data.clients) ? data.clients : []), ...(data.clientId ? [{ clientId: data.clientId }] : [])];
      for (const c of companies) {
        const denied = clientAccessError(session, c?.clientId);
        if (denied) return denied;
      }
      if (data.projectId) {
        const denied = await projectAccessError(session, data.projectId);
        if (denied) return denied;
      }
      // Only the owner or an admin gives permissions (payments plan, group A)
      const checked = staffFieldsUpdate(session, null, data);
      if ("error" in checked) return checked.error;
    }

    // Handle sync action to fix missing clientNames
    if (action === "sync-client-names") {
      console.log('🔄 Starting sync of client names for staff assignments...');
      
      try {
        // Get all staff members with populated clients
        const allStaff = await Staff.find({}).populate({
          path: 'clients.clientId',
          model: 'Client',
          select: 'name companyName'
        });
        
        let updatedCount = 0;
        
        for (const staff of allStaff) {
          let hasUpdates = false;
          const updatedAssignments = [];
          
          for (const assignment of staff.assignedProjects || []) {
            let clientName = assignment.clientName;
            
            // If clientName is missing or 'Unknown Client', try to find it
            if (!clientName || clientName === 'Unknown Client') {
              console.log(`🔍 Fixing clientName for staff ${staff.firstName} ${staff.lastName}, assignment ${assignment.projectName}`);
              
              // Try to find from staff's populated clients array
              const clientInfo = staff.clients?.find((client: any) => {
                const clientId = client.clientId._id || client.clientId;
                return clientId.toString() === assignment.clientId.toString();
              });
              
              if (clientInfo && clientInfo.clientId) {
                clientName = clientInfo.clientId.name || clientInfo.clientId.companyName || clientInfo.clientName;
                hasUpdates = true;
                console.log(`✅ Fixed clientName from populated clients: ${clientName}`);
              } else {
                // Fallback: fetch directly from Client collection
                try {
                  const clientDoc = await Client.findById(assignment.clientId);
                  if (clientDoc) {
                    clientName = clientDoc.name || clientDoc.companyName || 'Unknown Client';
                    hasUpdates = true;
                    console.log(`✅ Fixed clientName from Client collection: ${clientName}`);
                  }
                } catch (clientFetchError) {
                  console.error('❌ Error fetching client:', clientFetchError);
                }
              }
            }
            
            updatedAssignments.push({
              ...assignment.toObject(),
              clientName: clientName || 'Unknown Client'
            });
          }
          
          if (hasUpdates) {
            await Staff.findByIdAndUpdate(
              staff._id,
              { assignedProjects: updatedAssignments },
              { new: true }
            );
            updatedCount++;
            console.log(`✅ Updated staff ${staff.firstName} ${staff.lastName}`);
          }
        }
        
        return successResponse(
          { updatedStaffCount: updatedCount },
          `Sync completed. Updated ${updatedCount} staff members.`,
          200
        );
      } catch (syncError) {
        console.error('❌ Error during sync:', syncError);
        return errorResponse("Failed to sync client names", 500, syncError);
      }
    }

    // Handle staff assignment action
    if (action === "assign" && data.staffId && data.projectId) {
      if (!isValidObjectId(data.staffId)) {
        return errorResponse("Invalid staff ID format", 400);
      }

      if (!isValidObjectId(data.projectId)) {
        return errorResponse("Invalid project ID format", 400);
      }

      // Find the project with client information
      const project = await Projects.findById(data.projectId).populate('clientId', 'name');
      if (!project) {
        return errorResponse("Project not found", 404);
      }

      // Find the staff member
      const staff = await Staff.findById(data.staffId);
      if (!staff) {
        return errorResponse("Staff member not found", 404);
      }

      // Use the utility function to assign staff to project
      try {
        await assignStaffToProject(
          data.staffId,
          data.projectId,
          project.name,
          project.clientId._id.toString(),
          project.clientId.name
        );

        // Log the staff assignment activity
        try {
          const activityPayload = {
            user: data.user || {
              userId: 'system',
              fullName: 'System',
              email: 'system@admin.com'
            },
            clientId: project.clientId._id || 'unknown',
            projectId: data.projectId,
            projectName: project.name || 'Unknown Project',
            activityType: 'staff_assigned',
            category: 'staff',
            action: 'assign',
            description: `Assigned ${staff.firstName} ${staff.lastName} to project "${project.name}"`,
            message: data.message || 'Staff assigned to project via API',
            date: new Date().toISOString(),
            metadata: {
              staffName: `${staff.firstName} ${staff.lastName}`,
              staffId: staff._id.toString(),
            },
          };

          // Import axios for activity logging
          const axios = require('axios');
          const domain = process.env.NEXT_PUBLIC_DOMAIN || 'http://localhost:8080';
          
          await axios.post(`${domain}/api/activity`, activityPayload, {
            // Pass the caller's token so the activity is recorded as them
            headers: { Authorization: req.headers.get("authorization") ?? "" },
          });
          console.log(`✅ Staff assignment activity logged for ${staff.firstName} ${staff.lastName}`);
        } catch (activityError) {
          console.error('❌ Error logging staff assignment activity:', activityError);
          // Don't fail the operation if activity logging fails
        }

        return successResponse(
          {
            staffId: data.staffId,
            projectId: data.projectId,
            staffName: `${staff.firstName} ${staff.lastName}`,
            projectName: project.name,
            clientName: project.clientId.name,
            assignedAt: new Date().toISOString()
          },
          "Staff member assigned to project successfully",
          201
        );
      } catch (assignmentError: any) {
        return errorResponse(assignmentError.message || "Failed to assign staff to project", 500);
      }
    }

    // Handle regular staff creation
    if (!data.email) {
      return errorResponse("Email is required", 400);
    }

    if (!data.clientId) {
      return errorResponse("Client ID is required", 400);
    }

    if (!Types.ObjectId.isValid(data.clientId)) {
      return errorResponse("Invalid client ID format", 400);
    }

    // ✅ Validate client exists before creating staff
    try {
      await requireValidClient(data.clientId);
    } catch (clientError) {
      if (clientError instanceof Error) {
        return errorResponse(clientError.message, 404);
      }
      return errorResponse("Client validation failed", 404);
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(data.email)) {
      return errorResponse("Invalid email format", 400);
    }

    // ✅ Check if staff already exists within the same client
    const existingStaff = await Staff.findOne({ 
      email: data.email, 
      'clients.clientId': data.clientId 
    });
    if (existingStaff) {
      return errorResponse("Staff member already exists with this email for this client", 409);
    }

    // Check if login user already exists
    const existingLoginUser = await LoginUser.findOne({ email: data.email });
    if (existingLoginUser) {
      return errorResponse("User already exists with this email", 409);
    }

    const { password, ...staffData } = data;
    console.log(password);

    // Create new staff member
    const newStaff = new Staff(staffData);
    const savedStaff = await newStaff.save();

    // Create login user entry
    const loginPayload = {
      email: data.email,
      userType: "staff",
    };
    const newLoginUser = new LoginUser(loginPayload);
    await newLoginUser.save();

    // Invalidate cache
    const keys = await safeRedisKeysCache(`staff:*`);
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }

    return successResponse(
      savedStaff,
      "Staff member created successfully",
      201
    );
  } catch (error: unknown) {
    console.error("POST /users/staff error:", error);

    // Handle mongoose validation errors
    if (
      error &&
      typeof error === "object" &&
      "name" in error &&
      error.name === "ValidationError"
    ) {
      return errorResponse("Validation failed", 400, error);
    }

    return errorResponse("Failed to create staff member", 500, error);
  }
};

export const PUT = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const clientId = searchParams.get("clientId");

    if (!id) {
      return errorResponse("Staff ID is required for update", 400);
    }

    if (!clientId) {
      return errorResponse("Client ID is required", 400);
    }
    const denied = clientAccessError(session, clientId) ?? (await staffAccessError(session, id));
    if (denied) return denied;

    if (!isValidObjectId(id)) {
      return errorResponse("Invalid staff ID format", 400);
    }

    if (!Types.ObjectId.isValid(clientId)) {
      return errorResponse("Invalid client ID format", 400);
    }

    // ✅ Validate client exists before updating staff
    try {
      await requireValidClient(clientId);
    } catch (clientError) {
      if (clientError instanceof Error) {
        return errorResponse(clientError.message, 404);
      }
      return errorResponse("Client validation failed", 404);
    }

    const data = await req.json();

    // Remove sensitive fields that shouldn't be updated directly
    const { password, ...updateData } = data;
    console.log(password);

    // Validate email if provided
    if (updateData.email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(updateData.email)) {
        return errorResponse("Invalid email format", 400);
      }

      // ✅ Check if email is already used by another staff member within the same client
      const existingStaff = await Staff.findOne({
        email: updateData.email,
        'clients.clientId': clientId,
        _id: { $ne: id },
      });
      if (existingStaff) {
        return errorResponse(
          "Email already exists for another staff member in this client",
          409
        );
      }
    }

    // Get old email before update if email is being changed
    let oldEmail: string | undefined;
    if (updateData.email) {
      const oldStaff = await Staff.findById(id).select("email").lean();
      if (oldStaff && !Array.isArray(oldStaff)) {
        oldEmail = (oldStaff as { email?: string }).email;
      }
    }

    // Only the owner or an admin changes permissions, role, projects or companies (payments plan, group A)
    const checked = staffFieldsUpdate(session, (await loadProtectedStaffFields(id)) ?? {}, updateData);
    if ("error" in checked) return checked.error;

    // ✅ Find and update the staff member (filtered by both ID and clientId)
    const updatedStaff = await Staff.findOneAndUpdate(
      { _id: id, 'clients.clientId': clientId },
      { $set: { ...checked.update, updatedAt: new Date() } },
      { new: true, runValidators: true }
    );

    if (!updatedStaff) {
      return errorResponse("Staff member not found", 404);
    }

    // Update email in LoginUser if email was changed (LoginUser is keyed by email, not staffId)
    if (updateData.email && oldEmail) {
      await LoginUser.findOneAndUpdate(
        { email: oldEmail },
        { email: updateData.email }
      );
    }

    // Invalidate cache
    const keys = await safeRedisKeysCache(`staff:*`);
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }

    return successResponse(updatedStaff, "Staff member updated successfully");
  } catch (error: unknown) {
    console.error("PUT /users/staff error:", error);

    // Handle mongoose validation errors
    if (
      error &&
      typeof error === "object" &&
      "name" in error &&
      error.name === "ValidationError"
    ) {
      return errorResponse("Validation failed", 400, error);
    }

    return errorResponse("Failed to update staff member", 500, error);
  }
};

export const DELETE = async (req: NextRequest) => {
  // Bearer token authentication
  let session: Session;
  try {
    session = await checkValidClient(req, ["user", "superadmin"]);
  } catch (error) {
    return NextResponse.json(
      { success: false, message: error instanceof Error ? error.message : "Unauthorized" },
      { status: authStatus(error) }
    );
  }

  try {
    await connect();
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    const action = searchParams.get("action");
    const projectId = searchParams.get("projectId");
    const clientId = searchParams.get("clientId");
    const denied = clientAccessError(session, clientId) ?? (await staffAccessError(session, id));
    if (denied) return denied;

    if (!id) {
      return errorResponse("Staff ID is required for deletion", 400);
    }

    if (!clientId) {
      return errorResponse("Client ID is required", 400);
    }

    if (!isValidObjectId(id)) {
      return errorResponse("Invalid staff ID format", 400);
    }

    if (!Types.ObjectId.isValid(clientId)) {
      return errorResponse("Invalid client ID format", 400);
    }

    // ✅ Validate client exists before deleting staff
    try {
      await requireValidClient(clientId);
    } catch (clientError) {
      if (clientError instanceof Error) {
        return errorResponse(clientError.message, 404);
      }
      return errorResponse("Client validation failed", 404);
    }

    // Handle staff assignment removal action
    if (action === "remove_assign" && projectId) {
      if (!isValidObjectId(projectId)) {
        return errorResponse("Invalid project ID format", 400);
      }

      // ✅ Find the project and ensure it belongs to the same client
      const project = await Projects.findOne({ 
        _id: projectId, 
        clientId: clientId 
      });
      if (!project) {
        return errorResponse("Project not found", 404);
      }

      // ✅ Find the staff member and ensure it belongs to the same client
      const staff = await Staff.findOne({ 
        _id: id, 
        'clients.clientId': clientId 
      });
      if (!staff) {
        return errorResponse("Staff member not found", 404);
      }

      // Remove staff from project's assignedStaff array using utility function
      try {
        await removeStaffFromProject(id, projectId);

        // Log the staff removal activity
        try {
          const activityPayload = {
            user: {
              userId: 'system',
              fullName: 'System',
              email: 'system@admin.com'
            },
            clientId: project.clientId || 'unknown',
            projectId: projectId,
            projectName: project.name || project.projectName || 'Unknown Project',
            activityType: 'staff_unassigned',
            category: 'staff',
            action: 'unassign',
            description: `Removed ${staff.firstName} ${staff.lastName} from project "${project.name || project.projectName}"`,
            message: 'Staff removed from project via API',
            date: new Date().toISOString(),
            metadata: {
              staffName: `${staff.firstName} ${staff.lastName}`,
              staffId: staff._id.toString(),
            },
          };

          // Import axios for activity logging
          const axios = require('axios');
          const domain = process.env.NEXT_PUBLIC_DOMAIN || 'http://localhost:8080';
          
          await axios.post(`${domain}/api/activity`, activityPayload, {
            // Pass the caller's token so the activity is recorded as them
            headers: { Authorization: req.headers.get("authorization") ?? "" },
          });
          console.log(`✅ Staff removal activity logged for ${staff.firstName} ${staff.lastName}`);
        } catch (activityError) {
          console.error('❌ Error logging staff removal activity:', activityError);
          // Don't fail the operation if activity logging fails
        }

        return successResponse(
          {
            staffId: id,
            projectId: projectId,
            staffName: `${staff.firstName} ${staff.lastName}`,
            projectName: project.name || project.projectName,
            removedAt: new Date().toISOString()
          },
          "Staff member removed from project successfully"
        );
      } catch (removalError: any) {
        return errorResponse(removalError.message || "Failed to remove staff from project", 500);
      }
    }

    // Handle regular staff deletion
    // ✅ Find the staff member first and ensure it belongs to the same client
    const staffToDelete = await Staff.findOne({ 
      _id: id, 
      'clients.clientId': clientId 
    });
    if (!staffToDelete) {
      return errorResponse("Staff member not found", 404);
    }

    // Delete the staff member
    const deletedStaff = await Staff.findOneAndDelete({ 
      _id: id, 
      'clients.clientId': clientId 
    });

    // Delete the corresponding login user entry
    await LoginUser.findOneAndDelete({
      $or: [{ email: staffToDelete.email }, { staffId: id }],
    });

    // Invalidate cache
    const keys = await safeRedisKeysCache(`staff:*`);
    if (keys.length > 0) {
      await safeRedisDelCache(...keys);
    }

    return successResponse(deletedStaff, "Staff member deleted successfully");
  } catch (error: unknown) {
    console.error("DELETE /users/staff error:", error);
    return errorResponse("Failed to delete staff member", 500, error);
  }
};