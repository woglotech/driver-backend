/**
 * Vendor Bridge Controller
 * These endpoints are called by the VENDOR BACKEND, not directly by the apps.
 * They are secured by a shared API key (VENDOR_DRIVER_API_KEY).
 *
 * Routes (all under /api/v1/vendor):
 *   GET  /drivers              - List all registered drivers for vendor to browse
 *   POST /send-request         - Create a VendorRequest for a specific driver
 *   GET  /driver-calendar/:id  - Read a driver's availability calendar
 *   POST /assign-vehicle       - Update a driver's vehicle record with assignment details
 */
const Driver = require('../models/Driver');
const Kyc = require('../models/Kyc');
const VendorRequest = require('../models/VendorRequest');
const Vehicle = require('../models/Vehicle');
const Event = require('../models/Event');
const Notification = require('../models/Notification');
const { sendTripAssignedAlert, sendTripCancelledAlert, notifyDriverGeneral } = require('../services/pushService');

// ── Per-document KYC status for a set of drivers ───────────────────────────
// Mirrors adminController's recomputeDriverKycStatus "latest entry wins"
// logic, but keyed per document type instead of collapsed into one overall
// status, so the vendor app can show real admin-reviewed status per document.
async function getKycStatusByDriver(driverIds) {
  // Only driver/type/status/uploadedAt are ever read below — the projection
  // excludes fileUrlFront/fileUrlBack (full base64 document images), which
  // is what was making this scale badly: every "browse available drivers"
  // request was pulling every driver's every KYC document's full image
  // bytes just to compute a pending/approved/rejected status, and that
  // alone was enough to blow past the vendor backend's 10s timeout to this
  // endpoint as the driver/document count grew.
  const docs = await Kyc.find({ driver: { $in: driverIds } })
    .select('driver type status uploadedAt')
    .sort({ uploadedAt: 1 })
    .lean();

  const byDriver = {};
  docs.forEach((d) => {
    const key = d.driver.toString();
    if (!byDriver[key]) byDriver[key] = {};
    byDriver[key][d.type] = d.status; // later (later-uploaded) entries overwrite
  });
  return byDriver;
}

function buildDocumentStatus(kycByType) {
  const get = (type) => (kycByType && kycByType[type]) || 'not_uploaded';
  return {
    license: get('Driving License'),
    aadhaar: get('Aadhar Card'),
    // Covers drivers approved under the old PAN-specific requirement as well
    // as new ones uploading the generic 'Identity Proof' type — whichever is
    // actually approved wins; see REQUIRED_DOC_GROUPS in adminController.js.
    identityProof: get('PAN Card') !== 'not_uploaded' ? get('PAN Card') : get('Identity Proof'),
  };
}

// profilePicture can be an unbounded raw base64 string (uploadProfilePicture
// has no size limit) — this was the real cause of the OOM crash on this
// endpoint: every driver's full photo was embedded in every list response.
// Point at the proxy endpoint instead (excluded from selects below); it
// serves the same bytes on demand rather than inline in every list.
function driverPhotoUrl(req, driverId, hasPhoto) {
  if (!hasPhoto) return null;
  return `${req.protocol}://${req.get('host')}/api/v1/driver/${driverId}/photo`;
}

// ──────────────────────────────────────────────────────────────────
// GET /api/v1/vendor/drivers
// Returns all registered driver app users (name, phone, rating, etc.)
// ──────────────────────────────────────────────────────────────────
exports.getAvailableDrivers = async (req, res, next) => {
  try {
    const { search, vendorId } = req.query;
    let query = {};

    if (search && search.trim()) {
      const regex = new RegExp(search.trim(), 'i');
      query = {
        $or: [
          { name: regex },
          { phone: regex },
          { driverId: regex },
        ],
      };
    }

    // Without a search term this returned literally every driver in the
    // database, unbounded — fine when the fleet was small, but this is
    // exactly the "database got too large" scaling problem: as the driver
    // count grew, that full scan plus everything downstream started
    // blowing past the vendor backend's 10s timeout to this endpoint. A
    // search term already narrows results in practice; cap the unfiltered
    // browse case so this stays fast regardless of fleet size.
    // profilePicture is a raw, unbounded base64 field — excluding it from
    // the JSON response (via driverPhotoUrl below) didn't help the latency
    // here, because the -password select still pulled it out of Mongo for
    // every matched driver before it got stripped. With up to 300 drivers
    // per unfiltered browse, that's potentially hundreds of MB moved from
    // MongoDB to this process on every call. Exclude it at the query level
    // too, and use a separate cheap existence check for the hasPhoto flag.
    // Sorted by _id (needs no extra index — ObjectId already embeds
    // insertion order) so the unfiltered browse case's 300-cap is at least
    // a stable, deterministic window instead of whatever arbitrary order
    // MongoDB's natural scan happens to return — without this, a driver
    // could unpredictably fall in or out of the cap between requests with
    // no way to reliably find them via browsing.
    const drivers = await Driver.find(query)
      .select('-password -profilePicture')
      .sort({ _id: -1 })
      .limit(search && search.trim() ? 0 : 300)
      .lean();
    const driverIds = drivers.map(d => d._id);

    // If vendorId is provided, get their relationship status with these drivers
    let vendorRequests = [];
    let vendorVehicles = [];
    if (vendorId) {
      vendorRequests = await VendorRequest.find({
        vendorId,
        driver: { $in: driverIds },
      }).lean();
      vendorVehicles = await Vehicle.find({
        vendorId,
        driver: { $in: driverIds },
      }).lean();
    }

    const [kycByDriver, driversWithPhoto] = await Promise.all([
      getKycStatusByDriver(driverIds),
      Driver.find({ _id: { $in: driverIds }, profilePicture: { $exists: true, $nin: [null, ''] } }).select('_id').lean(),
    ]);
    const hasPhotoSet = new Set(driversWithPhoto.map(d => String(d._id)));

    const mapped = drivers.map(d => {
      let invitationStatus = null;
      
      // Check if driver has a vehicle assigned by this vendor (Accepted)
      const hasVehicle = vendorVehicles.find(v => v.driver && v.driver.toString() === d._id.toString());
      if (hasVehicle) {
        invitationStatus = 'accepted';
      } else {
        // Check if there is a request
        const request = vendorRequests.find(r => r.driver && r.driver.toString() === d._id.toString());
        if (request) {
          invitationStatus = request.status; // 'pending' or 'accepted'
        }
      }

      return {
        id: d._id.toString(),
        driverId: d.driverId,
        fullName: d.name || '',
        phone: d.phone || '',
        age: d.dob
          ? Math.floor((Date.now() - new Date(d.dob)) / (365.25 * 24 * 60 * 60 * 1000))
          : 0,
        address: d.address
          ? [d.address.line1, d.address.city, d.address.state].filter(Boolean).join(', ')
          : '',
        licenseNumber: d.license?.number || '',
        licenseTypes: d.license?.types || [],
        aadhaarNumber: d.documents?.aadharNumber || '',
        photoUrl: driverPhotoUrl(req, d._id, hasPhotoSet.has(d._id.toString())),
        rating: d.rating || 0,
        isVerified: d.isVerified || false,
        documentStatus: buildDocumentStatus(kycByDriver[d._id.toString()]),
        languages: d.languages || [],
        invitationStatus, // Real partnership status
        experience: null,
        totalTrips: null,
      };
    });

    res.json({ success: true, count: mapped.length, data: mapped });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/vendor/send-request
// Body: { driverId, vendorId, vendorName, agencyName, workLocation,
//         description, contactNumber, email, vehicleDetails }
// Creates a VendorRequest + notification for the driver
// ──────────────────────────────────────────────────────────────────
exports.sendVendorRequest = async (req, res, next) => {
  try {
    const {
      driverId,
      vendorId,
      vendorName,
      agencyName,
      workLocation,
      description,
      contactNumber,
      email,
      vehicleDetails,
    } = req.body;

    if (!driverId || !vendorId || !vendorName) {
      return res.status(400).json({
        success: false,
        error: 'driverId, vendorId and vendorName are required',
      });
    }

    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({ success: false, error: 'Driver not found' });
    }

    // Check if there's already a pending request from this vendor to this driver
    const existingRequest = await VendorRequest.findOne({
      driver: driverId,
      vendorId,
      status: 'pending',
    });
    if (existingRequest) {
      return res.status(409).json({
        success: false,
        error: 'A pending request from this vendor already exists for this driver',
      });
    }

    const request = await VendorRequest.create({
      vendorId,
      vendorName,
      agencyName,
      workLocation,
      description,
      contactNumber,
      email,
      driver: driverId,
      vehicleDetails: vehicleDetails || {},
    });

    // Push an in-app notification to the driver
    const vendorRequestTitle = 'New Vendor Request';
    const vendorRequestMessage = `${vendorName} has sent you a partnership request. Check Vendor Requests section.`;
    await Notification.create({
      driver: driverId,
      title: vendorRequestTitle,
      message: vendorRequestMessage,
      type: 'VENDOR_REQUEST',
      isRead: false,
    });
    notifyDriverGeneral(driverId, { title: vendorRequestTitle, body: vendorRequestMessage });

    res.status(201).json({
      success: true,
      data: {
        requestId: request._id,
        status: request.status,
        vendorName: request.vendorName,
        driverId: request.driver,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/vendor/booking-assigned
// Body: { driverId, bookingId, message }
// Called by the CUSTOMER backend whenever a driver is newly assigned to a
// booking. Previously the customer backend called POST /send-request for
// this, which is actually the unrelated vendor-partnership-invite endpoint
// (requires vendorId/vendorName, creates a VendorRequest) — every one of
// those calls 400'd silently, so a driver never got notified of a new
// booking at all. This is a dedicated endpoint for the real use case,
// mirroring notifyBookingCancelled below.
// ──────────────────────────────────────────────────────────────────
exports.notifyBookingAssigned = async (req, res, next) => {
  try {
    const { driverId, bookingId, message } = req.body;
    if (!driverId) {
      return res.status(400).json({ success: false, error: 'driverId is required' });
    }

    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({ success: false, error: 'Driver not found' });
    }

    await Notification.create({
      driver: driverId,
      title: 'New Trip Assigned',
      message: message || 'You have been assigned a new trip.',
      type: 'BOOKING_ASSIGNED',
      isRead: false,
    });

    // Best-effort phone push on top of the in-app Notification row above —
    // the in-app list only surfaces this once the driver opens/polls the
    // app, which could be minutes away; a real trip assignment is
    // time-sensitive the same way a vendor's "new booking" alert is.
    if (driver.fcmToken) {
      sendTripAssignedAlert(driver.fcmToken, { bookingId, message });
    }

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/vendor/booking-cancelled
// Body: { driverId, bookingId, cancelledBy, cancellationReason }
// Called by the CUSTOMER backend (not the vendor backend, despite this
// route group's name — it authenticates with the same shared bridge
// secret) whenever a booking already assigned to a driver gets cancelled
// by the customer or the vendor. Also pushes a phone notification now (see
// pushService) — previously the in-app Notification row below was the only
// way the driver learned about it, which could sit unseen for a while
// before the trip silently disappeared from their list on next poll.
// ──────────────────────────────────────────────────────────────────
exports.notifyBookingCancelled = async (req, res, next) => {
  try {
    const { driverId, bookingId, cancelledBy, cancellationReason } = req.body;
    if (!driverId) {
      return res.status(400).json({ success: false, error: 'driverId is required' });
    }

    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({ success: false, error: 'Driver not found' });
    }

    const who = cancelledBy === 'vendor' ? 'the vendor'
      : cancelledBy === 'admin' ? 'Woglo support'
      : 'the customer';
    await Notification.create({
      driver: driverId,
      title: 'Trip Cancelled',
      message: cancellationReason
        ? `Your trip was cancelled by ${who}: ${cancellationReason}`
        : `Your trip was cancelled by ${who}.`,
      type: 'BOOKING_CANCELLED',
      isRead: false,
    });

    if (driver.fcmToken) {
      sendTripCancelledAlert(driver.fcmToken, { bookingId, who, cancellationReason });
    }

    res.json({ success: true });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// GET /api/v1/vendor/driver-calendar/:driverId
// Returns the driver's upcoming calendar events so vendor can see
// which dates the driver is available / on leave / booked
// ──────────────────────────────────────────────────────────────────
exports.getDriverCalendar = async (req, res, next) => {
  try {
    const { driverId } = req.params;

    const driver = await Driver.findById(driverId).select('_id name');
    if (!driver) {
      return res.status(404).json({ success: false, error: 'Driver not found' });
    }

    // Get events from today onwards (next 90 days)
    const from = new Date();
    from.setHours(0, 0, 0, 0);
    const to = new Date(from);
    to.setDate(to.getDate() + 90);

    const events = await Event.find({
      driver: driverId,
      date: { $gte: from, $lte: to },
    }).sort({ date: 1 });

    const mapped = events.map(e => ({
      id: e._id,
      type: e.type,           // 'available' | 'leave' | 'booked'
      date: e.date.toISOString().split('T')[0], // YYYY-MM-DD
      description: e.description || '',
    }));

    res.json({ success: true, driverId, driverName: driver.name, events: mapped });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/vendor/assign-vehicle
// Body: { driverId, vendorId, vendorName, agencyName, workLocation,
//         vehicleDetails: { make, model, licensePlate, color, vehicleType, seatingCapacity },
//         fromDate, toDate, contactNumber, email }
// Creates or updates the Vehicle record in the driver backend and
// marks those calendar days as 'booked'
// ──────────────────────────────────────────────────────────────────
exports.assignVehicle = async (req, res, next) => {
  try {
    const {
      driverId,
      vendorId,
      vendorName,
      agencyName,
      workLocation,
      contactNumber,
      email,
      vehicleDetails,
      fromDate,
      toDate,
    } = req.body;

    if (!driverId || !vehicleDetails?.licensePlate) {
      return res.status(400).json({
        success: false,
        error: 'driverId and vehicleDetails.licensePlate are required',
      });
    }

    const driver = await Driver.findById(driverId);
    if (!driver) {
      return res.status(404).json({ success: false, error: 'Driver not found' });
    }

    const fromDateObj = fromDate ? new Date(fromDate) : new Date();
    const toDateObj = toDate ? new Date(toDate) : null;

    // Upsert vehicle by licensePlate + driver
    let vehicle = await Vehicle.findOne({
      driver: driverId,
      licensePlate: vehicleDetails.licensePlate,
    });

    if (vehicle) {
      // Update existing
      vehicle.vendorId = vendorId;
      vehicle.vendorName = vendorName;
      vehicle.vendorContactNumber = contactNumber || vehicle.vendorContactNumber;
      vehicle.vendorEmail = email || vehicle.vendorEmail;
      vehicle.agencyName = agencyName || vehicle.agencyName;
      vehicle.workLocation = workLocation || vehicle.workLocation;
      vehicle.vehicleType = vehicleDetails.vehicleType || vehicle.vehicleType;
      vehicle.seatingCapacity = vehicleDetails.seatingCapacity || vehicle.seatingCapacity;
      vehicle.make = vehicleDetails.make || vehicle.make;
      vehicle.model = vehicleDetails.model || vehicle.model;
      vehicle.color = vehicleDetails.color || vehicle.color;
      vehicle.year = vehicleDetails.year || vehicle.year;
      vehicle.assignedFromDate = fromDateObj;
      vehicle.assignedToDate = toDateObj;
      vehicle.isApproved = true;
      await vehicle.save();
    } else {
      vehicle = await Vehicle.create({
        driver: driverId,
        make: vehicleDetails.make || 'Unknown',
        model: vehicleDetails.model || 'Unknown',
        year: vehicleDetails.year,
        licensePlate: vehicleDetails.licensePlate,
        color: vehicleDetails.color,
        vehicleType: vehicleDetails.vehicleType,
        seatingCapacity: vehicleDetails.seatingCapacity,
        isApproved: true,
        vendorId,
        vendorName,
        vendorContactNumber: contactNumber,
        vendorEmail: email,
        agencyName,
        workLocation,
        assignedFromDate: fromDateObj,
        assignedToDate: toDateObj,
        partnershipDate: fromDateObj,
      });
    }

    // Mark calendar days as 'booked' for the date range
    if (fromDateObj && toDateObj) {
      const cursor = new Date(fromDateObj);
      cursor.setHours(0, 0, 0, 0);
      const end = new Date(toDateObj);
      end.setHours(0, 0, 0, 0);

      while (cursor <= end) {
        const nextDay = new Date(cursor);
        nextDay.setDate(nextDay.getDate() + 1);

        const existing = await Event.findOne({
          driver: driverId,
          date: { $gte: cursor, $lt: nextDay },
        });

        const eventData = {
          type: 'booked',
          description: `Assigned to ${vendorName} - ${vehicleDetails.licensePlate}`,
        };

        if (existing) {
          // Don't overwrite leave with booked — vendor should not assign on leave days
          if (existing.type !== 'leave') {
            await Event.updateOne({ _id: existing._id }, eventData);
          }
        } else {
          await Event.create({
            driver: driverId,
            date: new Date(cursor),
            ...eventData,
          });
        }

        cursor.setDate(cursor.getDate() + 1);
      }
    } else if (fromDateObj) {
      // Just mark today if toDate is missing
      const cursor = new Date(fromDateObj);
      cursor.setHours(0, 0, 0, 0);
      const nextDay = new Date(cursor);
      nextDay.setDate(nextDay.getDate() + 1);

      const existing = await Event.findOne({
        driver: driverId,
        date: { $gte: cursor, $lt: nextDay },
      });

      const eventData = {
        type: 'booked',
        description: `Assigned to ${vendorName} - ${vehicleDetails.licensePlate}`,
      };

      if (!existing) {
        await Event.create({
          driver: driverId,
          date: new Date(cursor),
          ...eventData,
        });
      } else if (existing.type !== 'leave') {
        await Event.updateOne({ _id: existing._id }, eventData);
      }
    }

    // Notify driver of vehicle assignment
    const vehicleAssignedMessage = `${vendorName} has assigned vehicle ${vehicleDetails.licensePlate} to you${
      fromDate ? ` from ${new Date(fromDate).toLocaleDateString('en-IN')}` : ''
    }${toDate ? ` to ${new Date(toDate).toLocaleDateString('en-IN')}` : ''}.`;
    await Notification.create({
      driver: driverId,
      title: 'Vehicle Assigned',
      message: vehicleAssignedMessage,
      type: 'VEHICLE_ASSIGNED',
      isRead: false,
    });
    notifyDriverGeneral(driverId, { title: 'Vehicle Assigned', body: vehicleAssignedMessage });

    res.json({
      success: true,
      data: {
        vehicleId: vehicle._id,
        licensePlate: vehicle.licensePlate,
        vendorName: vehicle.vendorName,
        assignedFromDate: vehicle.assignedFromDate,
        assignedToDate: vehicle.assignedToDate,
        // So the vendor backend's bridge caller can backfill this driver
        // onto any of this vendor's bookings already sitting on this
        // vehicle with no driver yet — see assignVehicle in
        // woglo-backend/controllers/vendorDriverBridgeController.js.
        driverId: driver._id,
        driverName: driver.name,
        driverPhone: driver.phone,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// GET /api/v1/vendor/drivers/partnered/:vendorId
// Returns all drivers currently associated with a specific vendor
// (Drivers who have an active vehicle assignment from that vendor OR pending/accepted requests)
// ──────────────────────────────────────────────────────────────────
exports.getPartneredDrivers = async (req, res, next) => {
  try {
    const { vendorId } = req.params;

    if (!vendorId) {
      return res.status(400).json({ success: false, error: 'vendorId is required' });
    }

    // 1. Find all vehicles associated with this vendor
    const vehicles = await Vehicle.find({ vendorId }).populate('driver').lean();

    // 2. Find all non-rejected requests (pending or accepted)
    const requests = await VendorRequest.find({
      vendorId,
      status: { $in: ['pending', 'accepted'] },
    })
      .populate('driver')
      .lean();

    const driverIds = [
      ...requests.filter(r => r.driver).map(r => r.driver._id),
      ...vehicles.filter(v => v.driver).map(v => v.driver._id),
    ];
    const kycByDriver = await getKycStatusByDriver(driverIds);

    const driverMap = new Map();

    // Process requests first (set base status)
    requests.forEach(r => {
      if (r.driver) {
        const d = r.driver;
        const status = (r.status || 'pending').toLowerCase();

        driverMap.set(d._id.toString(), {
          id: d._id.toString(),
          driverId: d.driverId,
          fullName: d.name || '',
          phone: d.phone || '',
          age: d.dob
            ? Math.floor((Date.now() - new Date(d.dob)) / (365.25 * 24 * 60 * 60 * 1000))
            : 0,
          photoUrl: driverPhotoUrl(req, d._id, !!d.profilePicture),
          rating: d.rating || 0,
          isVerified: d.isVerified || false,
          documentStatus: buildDocumentStatus(kycByDriver[d._id.toString()]),
          languages: d.languages || [],
          invitationStatus: status, // 'pending' or 'accepted'
          assignedVehicleNumber: null,
          assignedFromDate: r.assignedFromDate || null,
          assignedToDate: r.assignedToDate || null,
        });
      }
    });

    // Process vehicles (overwrites/completes the request data)
    vehicles.forEach(v => {
      if (v.driver) {
        const d = v.driver;
        driverMap.set(d._id.toString(), {
          id: d._id.toString(),
          driverId: d.driverId,
          fullName: d.name || '',
          phone: d.phone || '',
          age: d.dob
            ? Math.floor((Date.now() - new Date(d.dob)) / (365.25 * 24 * 60 * 60 * 1000))
            : 0,
          photoUrl: driverPhotoUrl(req, d._id, !!d.profilePicture),
          rating: d.rating || 0,
          isVerified: d.isVerified || false,
          documentStatus: buildDocumentStatus(kycByDriver[d._id.toString()]),
          languages: d.languages || [],
          invitationStatus: 'accepted',
          assignedVehicleNumber: v.licensePlate,
          assignedFromDate: v.assignedFromDate,
          assignedToDate: v.assignedToDate,
        });
      }
    });

    const mapped = Array.from(driverMap.values());

    res.json({ success: true, count: mapped.length, data: mapped });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// DELETE /api/v1/vendor/partnership/:driverId/:vendorId
// Terminates the partnership: deletes requests, vehicle assignments,
// and clears the driver's calendar of slots booked by this vendor.
// ──────────────────────────────────────────────────────────────────
exports.removeVendorPartnership = async (req, res, next) => {
  try {
    const { driverId, vendorId } = req.params;

    if (!driverId || !vendorId) {
      return res.status(400).json({
        success: false,
        error: 'driverId and vendorId are required',
      });
    }

    // 1. Delete all vendor requests from this vendor for this driver
    const deletedRequests = await VendorRequest.deleteMany({
      driver: driverId,
      vendorId: vendorId,
    });

    // 2. Delete vehicle assignments from this vendor for this driver
    // We search by driver and vendorId to ensure we only remove the vendor's assignment
    const deletedVehicles = await Vehicle.deleteMany({
      driver: driverId,
      vendorId: vendorId,
    });

    // 3. Clear 'booked' events from driver calendar that were associated with this vendor
    // Since we don't have a direct link to the vendorId in the Event model,
    // we have to rely on the description or we can assume any 'booked' events
    // that overlap with the removed assignments should be reconsidered.
    // For now, let's look for events mentioning 'Assigned to' in description if possible,
    // or just remove all 'booked' events for simplicity if we can't be precise.
    // A safer way is to just remove events that mention 'Assigned to' since that's what assignVehicle does.
    
    await Event.deleteMany({
      driver: driverId,
      type: 'booked',
      description: { $regex: /Assigned to/i }
    });

    // 4. Notify driver
    const partnershipTerminatedMessage = 'A vendor has removed you from their driver list and unassigned any vehicles.';
    await Notification.create({
      driver: driverId,
      title: 'Partnership Terminated',
      message: partnershipTerminatedMessage,
      type: 'PARTNERSHIP_REMOVED',
      isRead: false,
    });
    notifyDriverGeneral(driverId, { title: 'Partnership Terminated', body: partnershipTerminatedMessage });

    res.json({
      success: true,
      message: 'Partnership terminated successfully',
      details: {
        requestsDeleted: deletedRequests.deletedCount,
        vehiclesDeleted: deletedVehicles.deletedCount,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// POST /api/v1/vendor/accept-request
// Body: { driverId, vendorId }
// Mocks a driver's acceptance of a vendor's request.
// ──────────────────────────────────────────────────────────────────
exports.acceptVendorRequest = async (req, res, next) => {
  try {
    const { driverId, vendorId } = req.body;

    if (!driverId || !vendorId) {
      return res.status(400).json({ success: false, error: 'driverId and vendorId are required' });
    }

    const request = await VendorRequest.findOne({ 
      driver: driverId, 
      vendorId: vendorId, 
      status: 'pending' 
    });

    if (!request) {
      return res.status(404).json({ success: false, error: 'No pending request found for this driver and vendor' });
    }

    request.status = 'accepted';
    await request.save();

    // Create vehicle record if details are available
    const vDetails = request.vehicleDetails || {};
    if (vDetails.make && vDetails.model && vDetails.licensePlate) {
      // Check if vehicle already exists for this driver/plate
      let vehicle = await Vehicle.findOne({ 
        driver: driverId, 
        licensePlate: vDetails.licensePlate 
      });

      if (!vehicle) {
        await Vehicle.create({
          driver: driverId,
          make: vDetails.make,
          model: vDetails.model,
          year: vDetails.year,
          licensePlate: vDetails.licensePlate,
          color: vDetails.color,
          isApproved: true,
          vendorId: vendorId,
          vendorName: request.vendorName,
          agencyName: request.agencyName,
          workLocation: request.workLocation,
          description: request.description,
          partnershipDate: new Date()
        });
      }
    }

    // Notify driver
    const partnershipAcceptedMessage = `Your partnership with ${request.vendorName} has been simulated as accepted.`;
    await Notification.create({
      driver: driverId,
      title: 'Partnership Accepted (Simulation)',
      message: partnershipAcceptedMessage,
      type: 'VENDOR_REQUEST',
      isRead: false,
    });
    notifyDriverGeneral(driverId, { title: 'Partnership Accepted (Simulation)', body: partnershipAcceptedMessage });

    res.json({ success: true, message: 'Request accepted successfully' });
  } catch (error) {
    next(error);
  }
};

// ──────────────────────────────────────────────────────────────────
// DELETE /api/v1/vendor/vendor-account/:vendorId
// Called by Vendor Backend when a vendor deletes their account.
// Removes ALL VendorRequests + Vehicles + calendar events for this vendor
// across ALL drivers, so drivers' Vendor Requests and My Vehicles clear automatically.
// ──────────────────────────────────────────────────────────────────
exports.deleteVendorAccount = async (req, res, next) => {
  try {
    const { vendorId } = req.params;

    if (!vendorId) {
      return res.status(400).json({ success: false, error: 'vendorId is required' });
    }

    // 1. Find all vehicles assigned by this vendor (across all drivers)
    const vehicles = await Vehicle.find({ vendorId }).lean();

    // 2. Clear calendar events for each vehicle's license plate
    for (const v of vehicles) {
      if (v.licensePlate && v.driver) {
        await Event.deleteMany({
          driver: v.driver,
          type: 'booked',
          description: new RegExp(v.licensePlate, 'i'),
        });
      }
    }

    // 3. Delete all vehicles assigned by this vendor
    const deletedVehicles = await Vehicle.deleteMany({ vendorId });

    // 4. Delete all vendor requests from this vendor
    const deletedRequests = await VendorRequest.deleteMany({ vendorId });

    // 5. Notify all affected drivers
    const affectedDriverIds = [...new Set(vehicles.map(v => v.driver?.toString()).filter(Boolean))];
    const vendorDeletedMessage = 'A vendor you were partnered with has deleted their account. All associated requests and vehicle assignments have been removed.';
    for (const driverId of affectedDriverIds) {
      await Notification.create({
        driver: driverId,
        title: 'Vendor Account Deleted',
        message: vendorDeletedMessage,
        type: 'PARTNERSHIP_REMOVED',
        isRead: false,
      });
      notifyDriverGeneral(driverId, { title: 'Vendor Account Deleted', body: vendorDeletedMessage });
    }

    res.json({
      success: true,
      message: 'Vendor account data removed from all drivers',
      details: {
        vehiclesDeleted: deletedVehicles.deletedCount,
        requestsDeleted: deletedRequests.deletedCount,
        driversNotified: affectedDriverIds.length,
      },
    });
  } catch (error) {
    next(error);
  }
};
