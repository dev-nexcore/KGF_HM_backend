import 'dotenv/config';
import nodemailer from 'nodemailer';
import { Student } from '../../models/student.model.js';
import { Parent } from '../../models/parent.model.js';
import { Warden } from '../../models/warden.model.js';
import Tesseract from 'tesseract.js';
import { Staff } from '../../models/staff.model.js';
import { createAuditLog, AuditActionTypes } from '../../utils/auditLogger.js';
import { StudentInvoice } from '../../models/studentInvoice.model.js';
import { ManagementInvoice } from '../../models/managementInvoice.model.js';
import { StaffSalary } from '../../models/staffSalary.model.js';
import { Refund } from '../../models/refund.model.js';
import { sendBulkNotifications, sendNotification } from '../../utils/sendNotification.js';
import sendEmail from '../../utils/sendEmail.js';
import razorpay from '../../config/razorpay.config.js';
import crypto from 'crypto';

// configure SMTP transporter
const transporter = nodemailer.createTransport({

  host: process.env.MAIL_HOST,      // smtp.gmail.com
  port: +process.env.MAIL_PORT,      // 587
  secure: process.env.MAIL_SECURE === 'true',

  auth: {
    user: process.env.MAIL_USER,
    pass: process.env.MAIL_PASS
  }
});

const generateStudentInvoice = async (req, res) => {
  const { studentId, amount, invoiceType, dueDate, description, items, billingCycleStart, billingCycleEnd } = req.body;

  try {
    // Find student
    const student = await Student.findOne({ studentId });
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    // Generate invoice number
    const invoiceCount = await StudentInvoice.countDocuments();
    const invoiceNumber = `INV-${Date.now()}-${(invoiceCount + 1).toString().padStart(4, '0')}`;

    let finalAmount = Number(amount) || 0;
    let finalItems = items || [];
    
    if (finalItems.length > 0) {
      finalAmount = finalItems.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    } else if (amount) {
      // Backwards compatibility if sent from old form
      finalItems = [{ categoryName: invoiceType, amount: finalAmount }];
    }

    // Create invoice
    const newInvoice = new StudentInvoice({
      studentId: student._id,
      invoiceNumber,
      amount: finalAmount,
      invoiceType,
      items: finalItems,
      dueDate: new Date(dueDate),
      description,
      billingCycleStart: billingCycleStart ? new Date(billingCycleStart) : null,
      billingCycleEnd: billingCycleEnd ? new Date(billingCycleEnd) : null,
      generatedBy: req.admin?._id
    });

    await newInvoice.save();

    const formattedDueDate = dueDate ? new Date(dueDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'N/A';
    const formattedAmount = finalAmount.toLocaleString('en-IN');

    // Send in-app notification (for Student & Parent portals)
    try {
      await sendNotification({
        studentId: student._id,
        message: `New hostel bill (${invoiceNumber}) of ₹${formattedAmount} generated. Due Date: ${formattedDueDate}.`,
        type: 'fee',
        link: '/make-payment'
      });
    } catch (notifErr) {
      console.error("Notification creation error:", notifErr);
    }

    // Send email notification to Student and Parent
    try {
      const parent = await Parent.findOne({ studentId: student.studentId });
      const recipients = [student.email, parent?.email].filter(Boolean);
      const uniqueRecipients = [...new Set(recipients)];

      const emailHtml = `
        <p style="margin: 0 0 10px; font-size: 11px; font-weight: 700; color: #0066cc; text-transform: uppercase; letter-spacing: 1px;">Fee Invoice Generated</p>
        <h2 style="margin: 0 0 16px; font-size: 22px; color: #0f172a; font-weight: 700;">New Bill: ${invoiceNumber}</h2>
        <p style="margin: 0 0 20px; font-size: 15px; color: #475569; line-height: 1.6;">
          A new fee invoice has been generated for <strong>${student.firstName} ${student.lastName}</strong> (${student.studentId}).
        </p>
        <div style="border: 1px solid #e2e8f0; border-left: 4px solid #0066cc; border-radius: 6px; padding: 20px; margin-bottom: 20px; background-color: #f8fafc;">
          <table width="100%" border="0" cellspacing="0" cellpadding="0">
            <tr>
              <td style="padding: 6px 0; font-size: 14px; color: #64748b;">Invoice Number</td>
              <td style="padding: 6px 0; font-size: 14px; font-weight: 700; text-align: right; color: #0f172a;">${invoiceNumber}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; font-size: 14px; color: #64748b;">Total Amount</td>
              <td style="padding: 6px 0; font-size: 16px; font-weight: 800; text-align: right; color: #0066cc;">₹${formattedAmount}</td>
            </tr>
            <tr>
              <td style="padding: 6px 0; font-size: 14px; color: #64748b;">Due Date</td>
              <td style="padding: 6px 0; font-size: 14px; font-weight: 700; text-align: right; color: #dc2626;">${formattedDueDate}</td>
            </tr>
          </table>
        </div>
        <p style="margin: 0; font-size: 13px; color: #475569;">
          Please log in to the Student or Parent Portal to view details and complete the payment before the due date.
        </p>
      `;

      await Promise.all(
        uniqueRecipients.map((recipientEmail) =>
          sendEmail({
            to: recipientEmail,
            subject: `New Hostel Bill Generated (${invoiceNumber}) - ₹${formattedAmount}`,
            useKGFLayout: true,
            html: emailHtml
          }).catch((e) => console.error(`Invoice email failed for ${recipientEmail}:`, e.message))
        )
      );
    } catch (emailErr) {
      console.error("Error sending invoice emails:", emailErr);
    }

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Invoice Generated',
      description: `Generated invoice ${invoiceNumber} for ${student.firstName} ${student.lastName} - ₹${finalAmount}`,
      targetType: 'Invoice',
      targetId: invoiceNumber,
      targetName: `${student.firstName} ${student.lastName} - ${invoiceType}`
    });

    return res.json({
      message: "Invoice generated successfully",
      invoice: {
        invoiceNumber,
        studentName: `${student.firstName} ${student.lastName}`,
        amount: finalAmount,
        dueDate,
        status: 'pending'
      }
    });

  } catch (err) {
    console.error("Generate invoice error:", err);
    return res.status(500).json({ message: "Error generating invoice." });
  }
};

const getStudentInvoices = async (req, res) => {
  try {
    const { status, page = 1, limit = 10, search, studentId } = req.query;

    let query = {};
    if (status && status !== 'all') {
      query.status = status;
    }
    if (studentId) {
      query.studentId = studentId;
    }

    const skip = (page - 1) * limit;

    // Get invoices with student details
    const invoices = await StudentInvoice.find(query)
      .populate({
        path: 'studentId',
        select: 'firstName lastName studentId roomBedNumber email',
        populate: {
          path: 'roomBedNumber',
          select: 'roomNo floor itemName'
        }
      })
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Filter by search if provided
    let filteredInvoices = invoices;
    if (search) {
      filteredInvoices = invoices.filter(invoice => {
        const fullName = `${invoice.studentId?.firstName || ""} ${invoice.studentId?.lastName || ""}`.toLowerCase();
        return fullName.includes(search.toLowerCase()) || invoice.invoiceNumber.toLowerCase().includes(search.toLowerCase());
      });
    }

    const totalInvoices = await StudentInvoice.countDocuments(query);

    return res.json({
      message: "Student invoices fetched successfully",
      invoices: filteredInvoices.map(invoice => ({
        _id: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        studentName: invoice.studentId ? `${invoice.studentId.firstName} ${invoice.studentId.lastName}` : 'Unknown',
        roomNumber: invoice.studentId?.roomBedNumber ? `${invoice.studentId.roomBedNumber.roomNo}/${invoice.studentId.roomBedNumber.itemName}` : 'N/A',
        amount: invoice.amount,
        paidAmount: invoice.paidAmount,
        dueDate: invoice.dueDate,
        status: invoice.status,
        invoiceType: invoice.invoiceType,
        paidDate: invoice.paidDate,
        studentId: invoice.studentId?._id,
        transactionId: invoice.transactionId,
        items: invoice.items || [],
        createdAt: invoice.createdAt,
        description: invoice.description,
        billingCycleStart: invoice.billingCycleStart,
        billingCycleEnd: invoice.billingCycleEnd,
        paymentMethod: invoice.paymentMethod,
        parentScreenshot: invoice.parentScreenshot,
        adminScreenshot: invoice.adminScreenshot
      })),
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalInvoices / limit),
        totalInvoices
      }
    });

  } catch (err) {
    console.error("Get student invoices error:", err);
    return res.status(500).json({ message: "Error fetching student invoices." });
  }
};

const updateStudentInvoiceStatus = async (req, res) => {
  const { invoiceId } = req.params;
  const { status, paymentMethod, paidAmountToAdd, transactionId, notes, parentScreenshot, adminScreenshot } = req.body;

  try {
    const invoice = await StudentInvoice.findById(invoiceId)
      .populate('studentId', 'firstName lastName studentId email');

    if (!invoice) {
      return res.status(404).json({ message: "Invoice not found" });
    }

    const studentDisplayName = `${invoice.studentId?.firstName || ""} ${invoice.studentId?.lastName || ""}`.trim() || invoice.studentId?.studentId || "Student";

    // Handle partial payment logic
    if (paidAmountToAdd && Number(paidAmountToAdd) > 0) {
      invoice.paidAmount = (invoice.paidAmount || 0) + Number(paidAmountToAdd);
      invoice.paymentMethod = paymentMethod || invoice.paymentMethod;
      
      // If fully paid, update status
      if (invoice.paidAmount >= invoice.amount) {
        invoice.status = 'paid';
        invoice.paidDate = new Date();
      } else {
        invoice.status = 'pending'; // Keep as pending if partial
      }
    } else if (status) {
      // Direct status update
      invoice.status = status;
      if (status === 'paid') {
        invoice.paidAmount = invoice.amount; // Full payment
        invoice.paidDate = new Date();
        invoice.paymentMethod = paymentMethod || invoice.paymentMethod;
      }
    }

    if (transactionId) invoice.transactionId = transactionId;
    if (notes) invoice.description = invoice.description ? `${invoice.description}\nNotes: ${notes}` : `Notes: ${notes}`;
    if (parentScreenshot) invoice.parentScreenshot = parentScreenshot;
    if (adminScreenshot) invoice.adminScreenshot = adminScreenshot;

    await invoice.save();

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: `Invoice ${invoice.status.toUpperCase()}`,
      description: `Updated invoice ${invoice.invoiceNumber} for ${studentDisplayName}. Paid: ₹${invoice.paidAmount}/${invoice.amount}`,
      targetType: 'Invoice',
      targetId: invoice.invoiceNumber,
      targetName: `${studentDisplayName} - ₹${invoice.amount}`
    });

    return res.json({
      message: `Invoice updated successfully`,
      invoice
    });

  } catch (err) {
    console.error("Update invoice status error:", err);
    return res.status(500).json({ message: "Error updating invoice status." });
  }
};

const deleteStudentInvoice = async (req, res) => {
  const { invoiceId } = req.params;
  try {
    const invoice = await StudentInvoice.findById(invoiceId).populate('studentId', 'firstName lastName studentId');
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });

    if (invoice.status !== 'pending' || (invoice.paidAmount && invoice.paidAmount > 0)) {
      return res.status(400).json({ message: "Cannot delete an invoice that is already paid or partially paid." });
    }

    const studentDisplayName = `${invoice.studentId?.firstName || ""} ${invoice.studentId?.lastName || ""}`.trim() || invoice.studentId?.studentId || "Student";
    const invoiceNumber = invoice.invoiceNumber;
    const amount = invoice.amount;

    await StudentInvoice.findByIdAndDelete(invoiceId);

    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Invoice Deleted',
      description: `Deleted pending invoice ${invoiceNumber} for ${studentDisplayName}. Amount: ₹${amount}`,
      targetType: 'Invoice',
      targetId: invoiceNumber,
      targetName: `${studentDisplayName} - ₹${amount}`
    });

    return res.json({ message: "Invoice deleted successfully" });
  } catch (err) {
    console.error("Delete invoice error:", err);
    return res.status(500).json({ message: "Error deleting invoice." });
  }
};

const updateStudentInvoice = async (req, res) => {
  const { invoiceId } = req.params;
  const { dueDate, description, items, amount, invoiceType, billingCycleStart, billingCycleEnd } = req.body;
  
  try {
    const invoice = await StudentInvoice.findById(invoiceId).populate('studentId', 'firstName lastName studentId');
    if (!invoice) return res.status(404).json({ message: "Invoice not found" });

    if (invoice.status !== 'pending' || (invoice.paidAmount && invoice.paidAmount > 0)) {
      return res.status(400).json({ message: "Cannot edit an invoice that is already paid or partially paid." });
    }

    let finalAmount = Number(amount) || 0;
    let finalItems = items || [];
    
    if (finalItems.length > 0) {
      finalAmount = finalItems.reduce((sum, item) => sum + Number(item.amount || 0), 0);
    } else if (amount) {
      finalItems = [{ categoryName: invoiceType, amount: finalAmount }];
    }

    invoice.amount = finalAmount;
    invoice.items = finalItems;
    if (invoiceType) invoice.invoiceType = invoiceType;
    if (dueDate) invoice.dueDate = new Date(dueDate);
    if (description !== undefined) invoice.description = description;
    
    if (billingCycleStart !== undefined) invoice.billingCycleStart = billingCycleStart ? new Date(billingCycleStart) : null;
    if (billingCycleEnd !== undefined) invoice.billingCycleEnd = billingCycleEnd ? new Date(billingCycleEnd) : null;

    await invoice.save();

    const studentDisplayName = `${invoice.studentId?.firstName || ""} ${invoice.studentId?.lastName || ""}`.trim() || invoice.studentId?.studentId || "Student";
    
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Invoice Updated',
      description: `Updated pending invoice ${invoice.invoiceNumber} for ${studentDisplayName}. New Amount: ₹${finalAmount}`,
      targetType: 'Invoice',
      targetId: invoice.invoiceNumber,
      targetName: `${studentDisplayName} - ₹${finalAmount}`
    });

    return res.json({ message: "Invoice updated successfully", invoice });
  } catch (err) {
    console.error("Update invoice error:", err);
    return res.status(500).json({ message: "Error updating invoice." });
  }
};

// ====================== MANAGEMENT INVOICES ======================

const createManagementInvoice = async (req, res) => {
  const { vendorName, itemDescription, amount, category, purchaseDate } = req.body;

  try {
    // Generate invoice number
    const invoiceCount = await ManagementInvoice.countDocuments();
    const invoiceNumber = `MGT-${Date.now()}-${(invoiceCount + 1).toString().padStart(4, '0')}`;

    const newInvoice = new ManagementInvoice({
      invoiceNumber,
      vendorName,
      itemDescription,
      amount,
      category,
      purchaseDate: new Date(purchaseDate),
      processedBy: req.admin?._id
    });

    await newInvoice.save();

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Management Invoice Created',
      description: `Created management invoice ${invoiceNumber} for ${vendorName} - ₹${amount}`,
      targetType: 'Management Invoice',
      targetId: invoiceNumber,
      targetName: `${vendorName} - ${itemDescription}`
    });

    return res.json({
      message: "Management invoice created successfully",
      invoice: {
        invoiceNumber,
        vendorName,
        amount,
        status: 'pending'
      }
    });

  } catch (err) {
    console.error("Create management invoice error:", err);
    return res.status(500).json({ message: "Error creating management invoice." });
  }
};

const getManagementInvoices = async (req, res) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;

    let query = {};
    if (status && status !== 'all') {
      query.status = status;
    }

    const skip = (page - 1) * limit;

    const invoices = await ManagementInvoice.find(query)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const totalInvoices = await ManagementInvoice.countDocuments(query);

    return res.json({
      message: "Management invoices fetched successfully",
      invoices: invoices.map(invoice => ({
        _id: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        vendorName: invoice.vendorName,
        itemDescription: invoice.itemDescription,
        amount: invoice.amount,
        category: invoice.category,
        purchaseDate: invoice.purchaseDate,
        status: invoice.status
      })),
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalInvoices / limit),
        totalInvoices
      }
    });

  } catch (err) {
    console.error("Get management invoices error:", err);
    return res.status(500).json({ message: "Error fetching management invoices." });
  }
};

const updateManagementInvoiceStatus = async (req, res) => {
  const { invoiceId } = req.params;
  const { status, adminNotes } = req.body;

  try {
    const invoice = await ManagementInvoice.findById(invoiceId);

    if (!invoice) {
      return res.status(404).json({ message: "Management invoice not found" });
    }

    invoice.status = status;
    if (adminNotes) {
      invoice.adminNotes = adminNotes;
    }
    invoice.paymentMethod = paymentMethod || invoice.paymentMethod;
    if (status === 'approved') {
      invoice.paymentDate = new Date();
    }
    if (transactionId) invoice.transactionId = transactionId;
    if (notes) invoice.description = invoice.description ? `${invoice.description}\nNotes: ${notes}` : `Notes: ${notes}`;

    await invoice.save();

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: `Management Invoice ${status.charAt(0).toUpperCase() + status.slice(1)}`,
      description: `${status} management invoice ${invoice.invoiceNumber} for ${invoice.vendorName}`,
      targetType: 'Management Invoice',
      targetId: invoice.invoiceNumber,
      targetName: `${invoice.vendorName} - ₹${invoice.amount}`
    });

    return res.json({
      message: `Management invoice ${status} successfully`,
      invoice: {
        invoiceNumber: invoice.invoiceNumber,
        status: invoice.status
      }
    });

  } catch (err) {
    console.error("Update management invoice status error:", err);
    return res.status(500).json({ message: "Error updating management invoice status." });
  }
};


const generateStaffSalary = async (req, res) => {
  console.log("💰 Processing salary request:", req.body);
  const { 
    staffId, 
    month, 
    year, 
    basicSalary, 
    allowances = 0, 
    deductions = 0, 
    tax = 0, 
    pf = 0, 
    loanDeduction = 0,
    paymentMethod = 'bank_transfer',
    bankName = '',
    accountNumber = '',
    ifscCode = '',
    totalDays,
    attendanceDays,
    paidHolidays,
    unpaidLeaves
  } = req.body;

  try {
    // Basic validation
    if (!staffId || !month || !year || basicSalary === undefined) {
      console.log("❌ Validation failed: missing fields");
      return res.status(400).json({ message: "Missing required fields: staffId, month, year, or basicSalary" });
    }

    // Find staff member in both collections
    let staff = await Warden.findById(staffId);
    let staffType = 'Warden';
    if (!staff) {
      staff = await Staff.findById(staffId);
      staffType = 'Staff';
    }

    if (!staff) {
      console.log("❌ Staff member not found:", staffId);
      return res.status(404).json({ message: "Staff member not found in Wardens or Staff records" });
    }

    // Check if salary already exists for this month/year
    const existingSalary = await StaffSalary.findOne({ staffId, month, year });
    if (existingSalary) {
      console.log("❌ Salary already exists for this period");
      return res.status(400).json({ message: `Salary already generated for ${staff.firstName} in ${month}` });
    }

    // Ensure all values are numbers
    const bSalary = Number(basicSalary);
    const allow = Number(allowances);
    const ded = Number(deductions);
    const t = Number(tax);
    const p = Number(pf);
    const loan = Number(loanDeduction);

    if (isNaN(bSalary) || isNaN(allow) || isNaN(ded)) {
      console.log("❌ Invalid numeric values");
      return res.status(400).json({ message: "Invalid numeric values provided" });
    }

    // Calculate net salary
    const netSalary = bSalary + allow - ded - t - p - loan;

    const newSalary = new StaffSalary({
      staffId,
      onModel: staffType, // 'Warden' or 'Staff'
      month,
      year,
      basicSalary: bSalary,
      allowances: allow,
      deductions: ded,
      tax: t,
      pf: p,
      loanDeduction: loan,
      netSalary,
      paymentMethod,
      bankName,
      accountNumber,
      ifscCode,
      totalDays: Number(totalDays) || 0,
      attendanceDays: Number(attendanceDays) || 0,
      paidHolidays: Number(paidHolidays) || 0,
      unpaidLeaves: Number(unpaidLeaves) || 0,
      processedBy: req.admin?._id
    });

    await newSalary.save();
    console.log("✅ Salary saved successfully");

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Salary Generated',
      description: `Generated salary for ${staff.firstName} ${staff.lastName} for ${month}/${year} - ₹${netSalary}`,
      targetType: 'Salary',
      targetId: newSalary._id.toString(),
      targetName: `${staff.firstName} ${staff.lastName} - ${month}/${year}`
    });

    return res.json({
      success: true,
      message: "Staff salary generated successfully",
      salary: {
        _id: newSalary._id,
        staffName: `${staff.firstName} ${staff.lastName}`,
        month,
        year,
        basicSalary: bSalary,
        netSalary,
        status: 'pending',
        bankName,
        accountNumber,
        ifscCode,
        paymentMethod
      }
    });

  } catch (err) {
    console.error("🔥 Generate staff salary error:", err);
    if (err.name === 'ValidationError') {
      return res.status(400).json({ message: err.message });
    }
    if (err.code === 11000) {
      return res.status(400).json({ message: "Duplicate salary record detected" });
    }
    return res.status(500).json({ message: "Error generating staff salary." });
  }
};

const getStaffSalaries = async (req, res) => {
  try {
    const { month, year, status, page = 1, limit = 10 } = req.query;

    let query = {};
    if (month) query.month = month;
    if (year) query.year = parseInt(year);
    if (status && status !== 'all') query.status = status;

    const skip = (page - 1) * limit;

    const salaries = await StaffSalary.find(query)
      .populate('staffId', 'firstName lastName wardenId staffId email designation')
      .populate('processedBy', 'firstName lastName adminId')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const totalSalaries = await StaffSalary.countDocuments(query);

    // Calculate totals for the current month/year globally (ignore status filter for totals)
    const totalsQuery = {};
    if (month) totalsQuery.month = month;
    if (year) totalsQuery.year = parseInt(year);

    const totals = await StaffSalary.aggregate([
      { $match: totalsQuery },
      {
        $group: {
          _id: null,
          totalPayroll: { 
            $sum: { $add: [{ $ifNull: ['$basicSalary', 0] }, { $ifNull: ['$allowances', 0] }] } 
          },
          totalDeductions: { 
            $sum: { $add: [{ $ifNull: ['$deductions', 0] }, { $ifNull: ['$tax', 0] }, { $ifNull: ['$pf', 0] }, { $ifNull: ['$loanDeduction', 0] }] } 
          },
          totalPayout: {
            $sum: {
              $cond: [{ $eq: ['$status', 'paid'] }, { $ifNull: ['$netSalary', 0] }, 0]
            }
          }
        }
      }
    ]);

    return res.json({
      success: true,
      message: "Staff salaries fetched successfully",
      salaries: salaries.map(salary => ({
        _id: salary._id,
        staffName: salary.staffId ? `${salary.staffId.firstName} ${salary.staffId.lastName}` : 'Unknown Staff',
        role: salary.staffId?.designation || 'Warden', 
        employeeId: salary.staffId?.wardenId || salary.staffId?.staffId || 'N/A',
        month: salary.month,
        year: salary.year,
        basicSalary: salary.basicSalary,
        allowances: salary.allowances,
        deductions: salary.deductions,
        tax: salary.tax,
        pf: salary.pf,
        loanDeduction: salary.loanDeduction,
        totalDays: salary.totalDays,
        attendanceDays: salary.attendanceDays,
        paidHolidays: salary.paidHolidays,
        unpaidLeaves: salary.unpaidLeaves,
        netSalary: salary.netSalary,
        status: salary.status,
        paymentDate: salary.paymentDate,
        chequeNumber: salary.chequeNumber,
        chequeDate: salary.chequeDate,
        chequeImage: salary.chequeImage,
        bankName: salary.bankName,
        accountNumber: salary.accountNumber,
        ifscCode: salary.ifscCode,
        paymentMethod: salary.paymentMethod,
        processedByName: salary.processedBy ? `${salary.processedBy.firstName} ${salary.processedBy.lastName}` : 'System Admin'
      })),
      totals: {
        totalPayroll: totals[0]?.totalPayroll || 0,
        totalDeductions: totals[0]?.totalDeductions || 0,
        totalPayout: totals[0]?.totalPayout || 0
      },
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalSalaries / limit),
        totalSalaries
      }
    });

  } catch (err) {
    console.error("Get staff salaries error:", err);
    return res.status(500).json({ message: "Error fetching staff salaries." });
  }
};

const updateSalaryStatus = async (req, res) => {
  const { salaryId } = req.params;
  const { status, paymentMethod, bankName, chequeNumber, chequeDate } = req.body;

  try {
    const salary = await StaffSalary.findById(salaryId)
      .populate('staffId', 'firstName lastName wardenId staffId');

    if (!salary) {
      return res.status(404).json({ message: "Salary record not found" });
    }

    salary.status = status;
    if (status === 'paid') {
      salary.paymentDate = new Date();
      salary.paymentMethod = paymentMethod;
      if (paymentMethod === 'cheque') {
        salary.bankName = bankName || '';
        salary.chequeNumber = chequeNumber || null;
        salary.chequeDate = chequeDate ? new Date(chequeDate) : null;
        if (req.file) {
          salary.chequeImage = `/uploads/payment-screenshots/${req.file.filename}`;
        }
      } else if (paymentMethod === 'bank_transfer') {
        salary.bankName = bankName || '';
      }
    }

    await salary.save();

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: `Salary ${status.charAt(0).toUpperCase() + status.slice(1)}`,
      description: `Marked salary as ${status} for ${salary.staffId.firstName} ${salary.staffId.lastName} - ₹${salary.netSalary}`,
      targetType: 'Salary',
      targetId: salaryId,
      targetName: `${salary.staffId.firstName} ${salary.staffId.lastName} - ${salary.month}/${salary.year}`
    });

    return res.json({
      message: `Salary marked as ${status} successfully`,
      salary: {
        staffName: `${salary.staffId.firstName} ${salary.staffId.lastName}`,
        status: salary.status,
        paymentDate: salary.paymentDate
      }
    });

  } catch (err) {
    console.error("Update salary status error:", err);
    return res.status(500).json({ message: "Error updating salary status." });
  }
};

const generateSalarySlip = async (req, res) => {
  const { salaryId } = req.params;

  try {
    const salary = await StaffSalary.findById(salaryId)
      .populate('staffId', 'firstName lastName wardenId staffId email contactNumber designation');

    if (!salary) {
      return res.status(404).json({ message: "Salary record not found" });
    }

    // Generate detailed salary slip data
    const salarySlip = {
      staffDetails: {
        name: salary.staffId ? `${salary.staffId.firstName} ${salary.staffId.lastName}` : 'N/A',
        id: salary.staffId?.staffId || salary.staffId?.wardenId || 'N/A',
        email: salary.staffId?.email || 'N/A',
        contact: salary.staffId?.contactNumber || 'N/A',
        role: salary.staffId?.designation || 'Warden'
      },
      salaryDetails: {
        month: salary.month,
        year: salary.year,
        basicSalary: salary.basicSalary,
        allowances: salary.allowances,
        grossSalary: salary.basicSalary + salary.allowances,
        deductions: {
          tax: salary.tax,
          pf: salary.pf,
          loanDeduction: salary.loanDeduction,
          otherDeductions: salary.deductions,
          totalDeductions: salary.tax + salary.pf + salary.loanDeduction + salary.deductions
        },
        netSalary: salary.netSalary,
        paymentDate: salary.paymentDate,
        status: salary.status,
        paymentMethod: salary.paymentMethod,
        bankName: salary.bankName,
        accountNumber: salary.accountNumber,
        chequeNumber: salary.chequeNumber,
        chequeDate: salary.chequeDate
      },
      generatedAt: new Date(),
      generatedBy: req.admin?.adminId
    };

    return res.json({
      message: "Salary slip generated successfully",
      salarySlip
    });

  } catch (err) {
    console.error("Generate salary slip error:", err);
    return res.status(500).json({ message: "Error generating salary slip." });
  }
};

// ====================== REFUND MANAGEMENT ======================

const initiateRefund = async (req, res) => {
  const { studentId, amount, reason, paymentMethod, fees, securityDeposit, deduction, deductionReason } = req.body;

  try {
    // Find student
    const student = await Student.findOne({ studentId });
    if (!student) {
      return res.status(404).json({ message: "Student not found" });
    }

    // Generate refund ID
    const refundCount = await Refund.countDocuments();
    const refundId = `REF-${Date.now()}-${(refundCount + 1).toString().padStart(4, '0')}`;

    const newRefund = new Refund({
      refundId,
      studentId: student._id,
      amount,
      reason,
      paymentMethod,
      fees,
      securityDeposit,
      deduction,
      deductionReason,
      processedBy: req.admin?._id
    });

    await newRefund.save();

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Refund Initiated',
      description: `Initiated refund ${refundId} for ${student.firstName} ${student.lastName} - ₹${amount}`,
      targetType: 'Refund',
      targetId: refundId,
      targetName: `${student.firstName} ${student.lastName} - ₹${amount}`
    });

    return res.json({
      message: "Refund initiated successfully",
      refund: {
        refundId,
        studentName: `${student.firstName} ${student.lastName}`,
        amount,
        status: 'pending'
      }
    });

  } catch (err) {
    console.error("Initiate refund error:", err);
    return res.status(500).json({ message: "Error initiating refund." });
  }
};

const getRefunds = async (req, res) => {
  try {
    const { status, page = 1, limit = 10, search } = req.query;

    let query = {};
    if (status && status !== 'all') {
      query.status = status;
    }

    const skip = (page - 1) * limit;

    const refunds = await Refund.find(query)
      .populate('studentId', 'firstName lastName studentId')
      .populate('processedBy', 'adminId')
      .sort({ requestedAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    // Filter by search if provided
    let filteredRefunds = refunds;
    if (search) {
      filteredRefunds = refunds.filter(refund => {
        const studentName = refund.studentId ? `${refund.studentId.firstName} ${refund.studentId.lastName}` : '';
        return studentName.toLowerCase().includes(search.toLowerCase()) ||
               refund.refundId.toLowerCase().includes(search.toLowerCase());
      });
    }

    const totalRefunds = await Refund.countDocuments(query);

    return res.json({
      message: "Refunds fetched successfully",
      refunds: filteredRefunds.map(refund => ({
        _id: refund._id,
        refundId: refund.refundId,
        date: refund.requestedAt || refund.createdAt,
        recipientName: refund.studentId ? `${refund.studentId.firstName} ${refund.studentId.lastName}` : 'Unknown',
        studentId: refund.studentId?.studentId || 'N/A',
        amount: refund.amount,
        reason: refund.reason,
        status: refund.status,
        processedBy: refund.processedBy?.adminId || 'N/A',
        processedDate: refund.processedDate,
        paymentMethod: refund.paymentMethod,
        fees: refund.fees,
        securityDeposit: refund.securityDeposit,
        deduction: refund.deduction,
        deductionReason: refund.deductionReason,
        chequeNumber: refund.chequeNumber,
        bankName: refund.bankName,
        chequeDate: refund.chequeDate,
        chequeImage: refund.chequeImage ? refund.chequeImage.replace('/screenshots/', '/payment-screenshots/') : "",
        adminNotes: refund.adminNotes
      })),
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalRefunds / limit),
        totalRefunds
      }
    });

  } catch (err) {
    console.error("Get refunds error:", err);
    return res.status(500).json({ message: "Error fetching refunds." });
  }
};

const updateRefundStatus = async (req, res) => {
  const { refundId } = req.params;
  const { status, adminNotes, paymentMethod, deduction, deductionReason, chequeNumber, bankName, chequeDate } = req.body;

  try {
    const refund = await Refund.findOne({ refundId })
      .populate('studentId', 'firstName lastName studentId email');

    if (!refund) {
      return res.status(404).json({ message: "Refund not found" });
    }

    refund.status = status;
    if (adminNotes) {
      refund.adminNotes = adminNotes;
    }
    if (status === 'completed') {
      refund.processedDate = new Date();
      refund.paymentMethod = paymentMethod;
      if (deduction !== undefined) refund.deduction = Number(deduction);
      if (deductionReason) refund.deductionReason = deductionReason;
      if (chequeNumber) refund.chequeNumber = chequeNumber;
      if (bankName) refund.bankName = bankName;
      if (chequeDate) refund.chequeDate = new Date(chequeDate);
      if (req.file) {
        refund.chequeImage = `/uploads/payment-screenshots/${req.file.filename}`;
      }
      
      // The final amount is basically original amount - deduction
      // We don't overwrite refund.amount because that's the requested amount.
    }
    refund.processedBy = req.admin?._id;

    await refund.save();

    // Send email notification to student
    try {
      const statusText = status.toUpperCase();
      const statusEmoji = status === 'completed' ? '✅' : status === 'rejected' ? '❌' : '🔄';

      await transporter.sendMail({
        from: `"Hostel Admin" <${process.env.MAIL_USER}>`,
        to: refund.studentId.email,
        subject: `Refund Request ${statusText} - ${refund.refundId}`,
        text: `Hello ${refund.studentId.firstName} ${refund.studentId.lastName},

${statusEmoji} Your refund request has been ${status}.

Refund Details:
• Refund ID: ${refund.refundId}
• Amount: ₹${refund.amount}
• Reason: ${refund.reason}
• Status: ${statusText}
${status === 'completed' ? `• Payment Method: ${paymentMethod}` : ''}
${adminNotes ? `• Admin Notes: ${adminNotes}` : ''}

Request Date: ${new Date(refund.requestedAt || refund.createdAt).toLocaleDateString("en-IN")}
${status === 'completed' ? `Processed Date: ${new Date().toLocaleDateString("en-IN")}` : ''}

${status === 'completed' ?
            'Your refund has been processed successfully.' :
            status === 'rejected' ?
              'If you have any questions regarding this decision, please contact the hostel administration.' :
              'Your refund is being processed. You will be notified once completed.'}

– Hostel Admin`
      });
    } catch (emailErr) {
      console.error("Refund email error:", emailErr);
    }

    // Create audit log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: `Refund ${status.charAt(0).toUpperCase() + status.slice(1)}`,
      description: `${status} refund ${refund.refundId} for ${refund.studentId.firstName} ${refund.studentId.lastName} - ₹${refund.amount}`,
      targetType: 'Refund',
      targetId: refund.refundId,
      targetName: `${refund.studentId.firstName} ${refund.studentId.lastName} - ₹${refund.amount}`
    });

    // 🔔 Send in-app notification
    try {
      await sendNotification({
        studentId: refund.studentId._id,
        message: `Your refund request has been ${status.toUpperCase()}`,
        type: 'refund',
        link: '/refunds',
      });
    } catch (notifErr) {
      console.error("Failed to send refund notification:", notifErr);
    }

    return res.json({
      success: true,
      message: `Refund ${status} successfully`
    });

  } catch (err) {
    console.error("Update refund status error:", err);
    return res.status(500).json({ message: "Error updating refund status." });
  }
};

// ====================== RAZORPAY INTEGRATION ======================

const createRazorpayOrder = async (req, res) => {
  const { amount, currency = 'INR', receiptId, type } = req.body;

  try {
    const options = {
      amount: Math.round(amount * 100), // amount in the smallest currency unit
      currency,
      receipt: receiptId,
      notes: {
        type: type // 'student_invoice' or 'staff_salary'
      }
    };

    const order = await razorpay.orders.create(options);

    return res.json({
      success: true,
      order
    });
  } catch (err) {
    console.error("Create Razorpay order error:", err);
    return res.status(500).json({ message: "Error creating payment order." });
  }
};

const verifyRazorpayPayment = async (req, res) => {
    const { 
      razorpay_order_id, 
      razorpay_payment_id, 
      razorpay_signature,
      id, // Invoice ID or Salary ID
      type, // 'student_invoice' or 'staff_salary'
      amountPaid
    } = req.body;

    try {
      // 1. Verify signature
      const body = razorpay_order_id + "|" + razorpay_payment_id;
      const expectedSignature = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
        .update(body.toString())
        .digest('hex');

      const isSignatureValid = expectedSignature === razorpay_signature;

      if (!isSignatureValid) {
        return res.status(400).json({ success: false, message: "Invalid payment signature" });
      }

      // 2. Update the record
      if (type === 'student_invoice') {
        const invoice = await StudentInvoice.findById(id).populate('studentId');
        if (!invoice) return res.status(404).json({ message: "Invoice not found" });

        if (amountPaid) {
          invoice.paidAmount = (invoice.paidAmount || 0) + Number(amountPaid);
          if (invoice.paidAmount >= invoice.amount) {
            invoice.status = 'paid';
            invoice.paidDate = new Date();
          } else {
            invoice.status = 'pending';
          }
        } else {
          invoice.status = 'paid';
          invoice.paidDate = new Date();
          invoice.paidAmount = invoice.amount;
        }

        invoice.paymentMethod = 'razorpay';
        invoice.razorpayPaymentId = razorpay_payment_id;
        invoice.razorpayOrderId = razorpay_order_id;
        await invoice.save();

      // Audit Log
      await createAuditLog({
        adminId: req.admin?._id,
        adminName: req.admin?.adminId || 'System',
        actionType: 'Invoice Paid (Razorpay)',
        description: `Invoice ${invoice.invoiceNumber} paid via Razorpay by ${invoice.studentId?.studentName}`,
        targetType: 'Invoice',
        targetId: invoice.invoiceNumber,
        targetName: invoice.studentId?.studentName
      });

    } else if (type === 'staff_salary') {
      const salary = await StaffSalary.findById(id).populate('staffId');
      if (!salary) return res.status(404).json({ message: "Salary record not found" });

      salary.status = 'paid';
      salary.paymentDate = new Date();
      salary.paymentMethod = 'razorpay';
      salary.razorpayPaymentId = razorpay_payment_id;
      salary.razorpayOrderId = razorpay_order_id;
      await salary.save();

      // Audit Log
      await createAuditLog({
        adminId: req.admin?._id,
        adminName: req.admin?.adminId || 'System',
        actionType: 'Salary Paid (Razorpay)',
        description: `Salary paid via Razorpay to ${salary.staffId?.firstName} ${salary.staffId?.lastName}`,
        targetType: 'Salary',
        targetId: salary._id.toString(),
        targetName: `${salary.staffId?.firstName} ${salary.staffId?.lastName}`
      });
    }

    return res.json({
      success: true,
      message: "Payment verified and record updated successfully"
    });

  } catch (err) {
    console.error("Verify Razorpay payment error:", err);
    return res.status(500).json({ message: "Error verifying payment." });
  }
};

const verifyInvoicePaymentOCR = async (req, res) => {
  const { invoiceId } = req.params;
  const screenshotFile = req.file;

  if (!screenshotFile) {
    return res.status(400).json({ success: false, message: "No verification screenshot uploaded" });
  }

  try {
    const invoice = await StudentInvoice.findById(invoiceId).populate('studentId');
    if (!invoice) {
      return res.status(404).json({ success: false, message: "Invoice not found" });
    }

    if (!invoice.transactionId) {
      return res.status(400).json({ success: false, message: "This invoice does not have a parent submitted Transaction ID / UTR to match against" });
    }

    console.log("Running OCR on admin verification screenshot:", screenshotFile.path);
    const { data: { text } } = await Tesseract.recognize(screenshotFile.path, 'eng');
    console.log("OCR Extracted Text from Admin Screenshot:\n", text);

    // Extract UTR (12-digit number)
    const cleanedText = text.replace(/[\s-]/g, '');
    const match = cleanedText.match(/\b\d{12}\b/) || cleanedText.match(/\d{12}/);
    let adminUtr = null;
    if (match) {
      adminUtr = match[0];
    }

    console.log("Admin parsed UTR:", adminUtr);
    console.log("Parent submitted UTR:", invoice.transactionId);

    if (!adminUtr) {
      return res.status(400).json({
        success: false,
        message: "Could not detect a 12-digit UTR/Reference number from the uploaded screenshot. Please upload a clear image of the notification message."
      });
    }

    // Standardize comparison (remove spaces/dashes if any)
    const cleanParentUtr = invoice.transactionId.trim();
    const cleanAdminUtr = adminUtr.trim();

    if (cleanParentUtr !== cleanAdminUtr) {
      return res.status(400).json({
        success: false,
        mismatch: true,
        parentUtr: cleanParentUtr,
        adminUtr: cleanAdminUtr,
        message: `UTR Mismatch! Parent submitted: ${cleanParentUtr}, but Admin message contains: ${cleanAdminUtr}. Verification failed.`
      });
    }

    // Match successful! Update invoice details and status to paid
    invoice.status = 'paid';
    invoice.paidDate = new Date();
    invoice.adminScreenshot = screenshotFile.path;
    invoice.paidAmount = invoice.amount;
    await invoice.save();

    // Check if student has any other pending invoices
    const student = await Student.findById(invoice.studentId);
    if (student) {
      const pendingInvoices = await StudentInvoice.countDocuments({
        studentId: student._id,
        status: { $in: ['pending', 'overdue', 'pending_verification'] }
      });
      if (pendingInvoices === 0) {
        student.feeStatus = 'Paid';
        await student.save();
      }
    }

    // Audit Log
    await createAuditLog({
      adminId: req.admin?._id,
      adminName: req.admin?.adminId || 'System',
      actionType: 'Invoice Payment Verified (OCR)',
      description: `Verified payment for invoice ${invoice.invoiceNumber}. UTR ${cleanParentUtr} matched successfully.`,
      targetType: 'Invoice',
      targetId: invoice.invoiceNumber,
      targetName: student ? `${student.firstName} ${student.lastName}` : 'N/A'
    });

    return res.json({
      success: true,
      message: "Payment successfully verified and approved! UTR numbers matched.",
      utr: cleanParentUtr
    });

  } catch (err) {
    console.error("verifyInvoicePaymentOCR error:", err);
    return res.status(500).json({ success: false, message: "Error verifying payment OCR." });
  }
};

const extractAdminPaymentOCR = async (req, res) => {
  const screenshotFile = req.file;
  if (!screenshotFile) {
    return res.status(400).json({ success: false, message: "No verification screenshot uploaded" });
  }

  try {
    console.log("Running OCR on admin verification screenshot:", screenshotFile.path);
    const { data: { text } } = await Tesseract.recognize(screenshotFile.path, 'eng');
    console.log("OCR Extracted Text from Admin Screenshot:\n", text);

    // Extract UTR (12-digit number)
    const cleanedText = text.replace(/[\s-]/g, '');
    const match = cleanedText.match(/\b\d{12}\b/) || cleanedText.match(/\d{12}/);
    let extractedUtr = null;
    if (match) {
      extractedUtr = match[0];
    }

    // Extract amounts (looking for patterns like 13,500 or 13500)
    // We'll extract all numbers that could be amounts
    const amountMatches = text.match(/(?:Rs\.?|₹|INR)?\s*(\d{1,3}(?:,\d{2,3})*(?:\.\d{2})?|\d{3,6}(?:\.\d{2})?)/gi) || [];
    const detectedAmounts = [];
    
    amountMatches.forEach(m => {
      const numStr = m.replace(/[^\d.]/g, ''); // strip out currency symbols and commas
      const num = parseFloat(numStr);
      if (!isNaN(num) && num > 0) {
        detectedAmounts.push(num);
      }
    });

    return res.status(200).json({
      success: true,
      extractedUtr,
      detectedAmounts: [...new Set(detectedAmounts)],
      screenshotUrl: screenshotFile ? `/uploads/payment-screenshots/${screenshotFile.filename}` : null
    });

  } catch (error) {
    console.error("OCR Extraction API error:", error);
    return res.status(500).json({ success: false, message: "OCR processing failed", error: error.message });
  }
};

export {
  generateStudentInvoice,
  getStudentInvoices,
  updateStudentInvoiceStatus,
  updateStudentInvoice,
  deleteStudentInvoice,
  createManagementInvoice,
  getManagementInvoices,
  updateManagementInvoiceStatus,
  generateStaffSalary,
  getStaffSalaries,
  updateSalaryStatus,
  generateSalarySlip,
  initiateRefund,
  getRefunds,
  updateRefundStatus,
  createRazorpayOrder,
  verifyRazorpayPayment,
  verifyInvoicePaymentOCR,
  extractAdminPaymentOCR
}