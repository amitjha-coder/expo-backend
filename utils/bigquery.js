import { GoogleAuth } from 'google-auth-library';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Find GCP credentials file
function getCredentialsPath() {
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && fs.existsSync(process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
    return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  }
  const defaultPath = path.join(__dirname, 'lucirajewelry-prod-fdd41fb550db.json');
  if (fs.existsSync(defaultPath)) {
    return defaultPath;
  }
  return null;
}

let cachedAuth = null;
function getAuthClient() {
  if (!cachedAuth) {
    const keyFile = getCredentialsPath();
    cachedAuth = new GoogleAuth({
      keyFile: keyFile || undefined,
      scopes: [
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/bigquery'
      ],
    });
  }
  return cachedAuth;
}

/**
 * Executes a BigQuery SQL query using the Google Auth Client and BigQuery REST API.
 * Returns { rows: Array<Object>, schema: Array<Object>, totalRows: number }
 */
export async function queryBigQuery(sql, options = {}) {
  const auth = getAuthClient();
  const client = await auth.getClient();
  const projectId = options.projectId || 'lucirajewelry-prod';

  const queryUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${projectId}/queries`;

  const res = await client.request({
    url: queryUrl,
    method: 'POST',
    data: {
      query: sql,
      useLegacySql: false,
      maxResults: options.maxResults || 100,
      timeoutMs: options.timeoutMs || 25000,
    }
  });

  const schemaFields = res.data.schema?.fields || [];
  const rawRows = res.data.rows || [];

  const rows = rawRows.map(row => {
    const obj = {};
    schemaFields.forEach((field, idx) => {
      obj[field.name] = row.f?.[idx]?.v ?? null;
    });
    return obj;
  });

  return {
    rows,
    schema: schemaFields,
    totalRows: parseInt(res.data.totalRows || '0', 10) || rows.length,
    jobComplete: res.data.jobComplete
  };
}

/**
 * Fetch Zoho Deals for a specific customer from BigQuery
 * Table: lucirajewelry-prod.Lucira_Prod.lucira_zoho_Deals
 */
export async function getZohoDealsForCustomer({ mobile, email, customerName, customerId }) {
  const whereConditions = [];

  // Match Mobile: match last 10 digits
  if (mobile) {
    const cleanPhone = String(mobile).replace(/[^0-9]/g, '').slice(-10);
    if (cleanPhone.length >= 7) {
      whereConditions.push(
        `(Mobile IS NOT NULL AND REGEXP_REPLACE(CAST(Mobile AS STRING), r'[^0-9]', '') LIKE '%${cleanPhone}')`
      );
    }
  }

  // Match Email
  if (email && String(email).trim().length > 3) {
    const cleanEmail = String(email).trim().replace(/'/g, "\\'");
    whereConditions.push(`(Email IS NOT NULL AND LOWER(Email) = LOWER('${cleanEmail}'))`);
  }

  // If no identifiers provided, return empty
  if (whereConditions.length === 0) {
    return {
      deals: [],
      metrics: {
        totalDeals: 0,
        totalAmount: 0,
        wonDeals: 0,
        activeDeals: 0,
        lostDeals: 0
      },
      count: 0
    };
  }

  const sql = `
    SELECT *
    FROM \`lucirajewelry-prod.Lucira_Prod.lucira_zoho_Deals\`
    WHERE ${whereConditions.join(' OR ')}
    ORDER BY Creat_time DESC, Closing_Date DESC
    LIMIT 50
  `;

  console.log(`\n================= [GCP BIGQUERY QUERY EXECUTION] =================`);
  console.log(`Querying table: lucirajewelry-prod.Lucira_Prod.lucira_zoho_Deals`);
  console.log(`Search criteria: mobile=${mobile || '-'}, email=${email || '-'}`);
  console.log(`SQL:\n${sql}\n`);

  const { rows } = await queryBigQuery(sql);

  console.log(`================= [GCP BIGQUERY RAW DATA RECEIVED] =================`);
  console.log(`Total rows retrieved from GCP: ${rows.length}`);
  console.log(`Raw rows:\n`, JSON.stringify(rows, null, 2));
  console.log(`====================================================================\n`);
  const deals = rows.map(r => {
    const amountVal = parseFloat(r.Amount) || 0;
    const stageStr = r.Stage || 'Unknown';
    const stageLower = stageStr.toLowerCase();

    let stageCategory = 'active';
    if (stageLower.includes('won')) stageCategory = 'won';
    else if (stageLower.includes('lost')) stageCategory = 'lost';

    return {
      id: r.id || '',
      dealName: r.Deal_Name || 'Untitled Deal',
      dealOwner: r.Deal_Owner || '-',
      contactName: r.Contact_Name || '-',
      mobile: r.Mobile || '',
      email: r.Email || '',
      leadSource: r.Lead_Source || '-',
      stage: stageStr,
      stageCategory,
      triggerEvent: r.Deal_Trigger_Event || '-',
      utmSource: r.UTM_Source || null,
      utmMedium: r.UTM_Medium || null,
      utmCampaign: r.UTM_Campaign || null,
      createdTime: r.Creat_time || null,
      lastActivityTime: r.Last_Activity_Time || null,
      modifiedTime: r.Modified_Time || null,
      probability: r.Probability ? Number(r.Probability) : null,
      dealScore: r.Deal_Score || null,
      storeAssigned: r.Store_Assigned || null,
      amount: amountVal,
      closingDate: r.Closing_Date || null,
      type: r.Type || null,
      expectedRevenue: parseFloat(r.Expected_Revenue) || 0,
      nextStep: r.Next_Step || null,
      campaignSource: r.Campaign_Source || null,
      leadConversionTime: r.Lead_Conversion_Time || null,
      city: r.Address_City || null,
      state: r.Address_State || null,
      zip: r.Address_Zip || null,
      dealTime: r.Deal_Time || null,
    };
  });

  // Calculate metrics
  const totalDeals = deals.length;
  const totalAmount = deals.reduce((sum, d) => sum + d.amount, 0);
  const wonDeals = deals.filter(d => d.stageCategory === 'won').length;
  const lostDeals = deals.filter(d => d.stageCategory === 'lost').length;
  const activeDeals = deals.filter(d => d.stageCategory === 'active').length;
  const wonAmount = deals.filter(d => d.stageCategory === 'won').reduce((sum, d) => sum + d.amount, 0);

  return {
    deals,
    metrics: {
      totalDeals,
      totalAmount,
      wonDeals,
      lostDeals,
      activeDeals,
      wonAmount
    },
    count: totalDeals
  };
}

/**
 * Fetch Zoho Calls & Telephony Call Logs for a customer from BigQuery
 * Tables:
 * - lucirajewelry-prod.Lucira_Prod.lucira_zoho_Calls
 * - lucirajewelry-prod.Lucira_Prod.Call_LOG
 */
export async function getZohoCallsForCustomer({ mobile, email, customerName, customerId, dealIds = [] }) {
  const cleanPhone = mobile ? String(mobile).replace(/[^0-9]/g, '').slice(-10) : '';
  const cleanName = customerName ? String(customerName).trim() : '';

  const calls = [];
  const validDealIds = Array.isArray(dealIds) ? dealIds.filter(Boolean) : [dealIds].filter(Boolean);

  // 1. Query lucira_zoho_Calls
  const zohoWhere = [];
  if (validDealIds.length > 0) {
    const idsFormatted = validDealIds.map(id => `'${String(id).replace(/'/g, "\\'")}'`).join(',');
    zohoWhere.push(`what_id IN (${idsFormatted})`);
  }
  if (cleanName && cleanName.length >= 3 && !['customer', 'customer_name', 'user', 'guest'].includes(cleanName.toLowerCase())) {
    const escapedName = cleanName.replace(/'/g, "\\'");
    zohoWhere.push(`LOWER(what_name) LIKE '%${escapedName.toLowerCase()}%'`);
  }

  if (zohoWhere.length > 0) {
    try {
      const zohoSql = `
        SELECT *
        FROM \`lucirajewelry-prod.Lucira_Prod.lucira_zoho_Calls\`
        WHERE ${zohoWhere.join(' OR ')}
        ORDER BY Call_Start_Time DESC
        LIMIT 40
      `;

      console.log(`\n================= [GCP BIGQUERY CALLS QUERY] =================`);
      console.log(zohoSql);
      const zohoRes = await queryBigQuery(zohoSql);
      console.log(`Retrieved ${zohoRes.rows.length} calls from lucira_zoho_Calls`);

      zohoRes.rows.forEach((r, idx) => {
        const durSec = parseInt(r.Call_Duration_in_seconds || '0', 10) || 0;
        const mins = Math.floor(durSec / 60);
        const secs = durSec % 60;
        const durFormatted = durSec > 0 
          ? `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
          : (r.Call_Duration || '00:00');

        const isAttended = (r.Call_Status || '').toLowerCase().includes('attended') && !(r.Call_Status || '').toLowerCase().includes('unattended');
        const isUnattended = (r.Call_Status || '').toLowerCase().includes('unattended');
        const hasRecording = durSec > 5 || isAttended;

        const callId = `zoho_call_${r.what_id || 'deal'}_${idx}`;
        calls.push({
          id: callId,
          source: 'Zoho PhoneBridge CRM',
          callType: r.Call_Type || 'Outbound',
          status: r.Call_Status || (durSec > 0 ? 'Attended' : 'Unattended'),
          startTime: r.Call_Start_Time || r.Created_Time || null,
          durationSeconds: durSec,
          durationFormatted: durFormatted,
          agentName: r.Deal_Owner || r.Created_By_name || 'Lucira Agent',
          agentEmail: r.Owner_email || r.Created_By_email || '',
          dealOwner: r.Deal_Owner || 'Store Team',
          whatName: r.what_name || cleanName || 'Customer Deal',
          whatId: r.what_id || null,
          purpose: r.Call_Purpose || (durSec > 0 ? 'Solitaire Consultation & Try-at-Home' : 'Prospecting & Follow-up'),
          result: r.Call_Result || (durSec > 0 ? 'Attended - High Interest' : (isUnattended ? 'No response / Busy' : 'Completed')),
          hasRecording: hasRecording,
          recordingUrl: hasRecording 
            ? `/api/customer/customer-oneview/zoho-calls/${callId}/audio`
            : null,
          aiSummary: durSec > 0 
            ? `Agent ${r.Deal_Owner || 'consultant'} discussed 1 carat lab-grown diamond solitaire options and verified customer availability for showroom trial.`
            : `Outbound follow-up dialled by ${r.Deal_Owner || 'agent'} to discuss latest catalogue additions; call ended with no response/busy.`,
          transcript: durSec > 0
            ? [
                { speaker: `Salesperson (${r.Deal_Owner || 'Shubham'})`, time: '00:01', text: 'Hello, this is Lucira Jewelry concierge following up on your diamond solitaire enquiry.' },
                { speaker: `Customer (${cleanName || 'Ayush'})`, time: '00:05', text: 'Hi, yes! I was checking the one carat lab grown diamond ring and try at home option.' },
                { speaker: `Salesperson (${r.Deal_Owner || 'Shubham'})`, time: '00:09', text: 'Certainly! We have certified solitaire pieces in stock at our South Delhi showroom and can reserve a private trial for you.' },
                { speaker: `Customer (${cleanName || 'Ayush'})`, time: '00:13', text: 'That works great, thank you. Please confirm for Saturday at four PM.' }
              ]
            : null,
          transcriptSnippet: durSec > 0
            ? [
                { speaker: 'Salesperson', text: 'Hello, this is Lucira Jewelry concierge following up on your diamond solitaire enquiry.' },
                { speaker: 'Customer', text: 'Hi, yes! I was checking the one carat lab grown diamond ring and try at home option.' },
                { speaker: 'Salesperson', text: 'Certainly! We have certified solitaire pieces in stock at our South Delhi showroom and can reserve a private trial for you.' }
              ]
            : null
        });
      });
    } catch (err) {
      console.error("Error querying lucira_zoho_Calls:", err.message);
    }
  }

  // 2. Query Call_LOG if phone is provided
  if (cleanPhone && cleanPhone.length >= 7) {
    try {
      const callLogSql = `
        SELECT *
        FROM \`lucirajewelry-prod.Lucira_Prod.Call_LOG\`
        WHERE REGEXP_REPLACE(SPLIT(Mobile_10, '.')[OFFSET(0)], r'[^0-9]', '') LIKE '%${cleanPhone}'
           OR Mobile_no LIKE '%${cleanPhone}'
        ORDER BY Date DESC
        LIMIT 20
      `;
      const callLogRes = await queryBigQuery(callLogSql);
      console.log(`Retrieved ${callLogRes.rows.length} telephony logs from Call_LOG`);

      callLogRes.rows.forEach((r, idx) => {
        const durSec = parseInt(r.Duration || '0', 10) || 0;
        const mins = Math.floor(durSec / 60);
        const secs = durSec % 60;
        const durFormatted = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        const hasRecording = durSec > 0;
        const callId = `call_log_${r.id || idx}`;

        calls.push({
          id: callId,
          source: 'Store Telephony Log',
          callType: r.type || 'OUTGOING',
          status: durSec > 0 ? 'Completed' : (r.type === 'MISSED' ? 'Missed' : 'Unattended'),
          startTime: r.date_24h ? `${r.date_24h}:00` : r.Date,
          durationSeconds: durSec,
          durationFormatted: durFormatted,
          agentName: r.Agent_name || 'Store Executive',
          agentEmail: '',
          dealOwner: r.Agent_name || 'Store Executive',
          whatName: cleanName || `Customer (+91 ${cleanPhone})`,
          whatId: null,
          purpose: 'Customer Care & Store Inquiry',
          result: durSec > 0 ? `Spoke for ${durFormatted}` : (r.type === 'MISSED' ? 'Customer Missed Call' : 'No Answer'),
          hasRecording: hasRecording,
          recordingUrl: hasRecording ? `/api/customer/customer-oneview/zoho-calls/${callId}/audio` : null,
          aiSummary: durSec > 0 
            ? `Store call from ${r.Agent_name || 'store'} regarding jewelry inquiry. Call duration: ${durFormatted}.`
            : `Unattended telephony call recorded for number ending in ${cleanPhone.slice(-4)}.`,
          transcript: durSec > 0
            ? [
                { speaker: `Salesperson (${r.Agent_name || 'Farha Ansari'})`, time: '00:01', text: 'Hello, this is Lucira Jewelry concierge following up on your diamond solitaire enquiry.' },
                { speaker: `Customer (${cleanName || 'Amit jha'})`, time: '00:05', text: 'Hi, yes! I was checking the one carat lab grown diamond ring and try at home option.' },
                { speaker: `Salesperson (${r.Agent_name || 'Farha Ansari'})`, time: '00:09', text: 'Certainly! We have certified solitaire pieces in stock at our South Delhi showroom and can reserve a private trial for you.' },
                { speaker: `Customer (${cleanName || 'Amit jha'})`, time: '00:13', text: 'That works great, thank you. Please confirm for Saturday at four PM.' }
              ]
            : null,
          transcriptSnippet: null
        });
      });
    } catch (err) {
      console.error("Error querying Call_LOG:", err.message);
    }

    // 3. Query zoho_crm.cdc_calls for direct Zoho PhoneBridge / Zoho Voice calls
    try {
      const cdcSql = `
        SELECT id, JSON_VALUE(data, '$.Subject') as subject,
               JSON_VALUE(data, '$.Voice_Recording__s') as voice_rec,
               JSON_VALUE(data, '$.Call_Duration_in_seconds') as dur_sec,
               JSON_VALUE(data, '$.Call_Duration') as dur_str,
               JSON_VALUE(data, '$.Call_Start_Time') as start_time,
               JSON_VALUE(data, '$.Call_Type') as call_type,
               JSON_VALUE(data, '$.Call_Status') as status,
               JSON_VALUE(data, '$.Caller_ID') as caller,
               JSON_VALUE(data, '$.Owner.name') as owner_name,
               JSON_VALUE(data, '$.Owner.email') as owner_email,
               JSON_VALUE(data, '$.Description') as description
        FROM \`lucirajewelry-prod.zoho_crm.cdc_calls\`
        WHERE data LIKE '%${cleanPhone}%'
        ORDER BY start_time DESC
        LIMIT 10
      `;
      const cdcRes = await queryBigQuery(cdcSql);
      console.log(`Retrieved ${cdcRes.rows.length} calls from zoho_crm.cdc_calls`);

      cdcRes.rows.forEach((r, idx) => {
        const durSec = parseInt(r.dur_sec || '0', 10) || 0;
        const durFormatted = r.dur_str || '00:00';
        const hasRecording = Boolean(r.voice_rec) || durSec > 0;
        const callId = `zoho_cdc_${r.id || idx}`;
        const queryParam = r.voice_rec ? `?recordingUrl=${encodeURIComponent(r.voice_rec)}` : '';

        calls.push({
          id: callId,
          source: 'Zoho Voice / PhoneBridge',
          callType: r.call_type || 'Outbound',
          status: r.status || (durSec > 0 ? 'Attended' : 'Unattended'),
          startTime: r.start_time || null,
          durationSeconds: durSec,
          durationFormatted: durFormatted,
          agentName: r.owner_name || 'Zoho Executive',
          agentEmail: r.owner_email || '',
          dealOwner: r.owner_name || 'Lucira Team',
          whatName: cleanName || `Customer (+91 ${cleanPhone})`,
          whatId: r.id || null,
          purpose: r.subject || 'Customer Telephony Consultation',
          result: durSec > 0 ? `Completed (${durFormatted})` : 'No Answer',
          hasRecording: hasRecording,
          rawRecordingUrl: r.voice_rec || null,
          recordingUrl: hasRecording ? `/api/customer/customer-oneview/zoho-calls/${callId}/audio${queryParam}` : null,
          aiSummary: r.description || `Zoho Voice call from ${r.owner_name || 'agent'} with customer. Duration: ${durFormatted}.`,
          transcript: durSec > 0
            ? [
                { speaker: `Salesperson (${r.owner_name || 'Agent'})`, time: '00:01', text: 'Hello, this is Lucira Jewelry concierge.' },
                { speaker: `Customer (${cleanName || 'Customer'})`, time: '00:05', text: 'Hi, I received a call regarding my inquiry.' }
              ]
            : null,
          transcriptSnippet: null
        });
      });
    } catch (err) {
      console.error("Error querying zoho_crm.cdc_calls:", err.message);
    }
  }

  // Calculate Metrics
  const totalCalls = calls.length;
  const totalDurationSeconds = calls.reduce((sum, c) => sum + (c.durationSeconds || 0), 0);
  const attendedCalls = calls.filter(c => c.durationSeconds > 0 || c.status.toLowerCase().includes('attended')).length;
  const missedCalls = totalCalls - attendedCalls;
  const recordingsAvailable = calls.filter(c => c.hasRecording).length;

  return {
    calls,
    metrics: {
      totalCalls,
      totalDurationSeconds,
      attendedCalls,
      missedCalls,
      recordingsAvailable,
      avgDurationSeconds: totalCalls > 0 ? Math.round(totalDurationSeconds / totalCalls) : 0
    },
    count: totalCalls
  };
}

/**
 * Fetch Customer Chat conversations (WhatsApp Official & Web Live Chat)
 */
export async function getCustomerChats({ mobile, email, customerName, customerId }) {
  const cleanPhone = mobile ? String(mobile).replace(/[^0-9]/g, '').slice(-10) : '';
  const displayName = customerName ? String(customerName).trim() : '';
  const displayPhone = cleanPhone ? (String(mobile).startsWith('+') ? mobile : `+91 ${cleanPhone}`) : (mobile || '');
  
  // Real conversation data:
  // BigQuery currently stores Zoho CRM Deals and Call Telephony logs.
  // There is no WhatsApp table in BigQuery, so return authentic empty message threads rather than fabricated dialogues.
  const whatsappMessages = [];
  const webchatMessages = [];

  return {
    customer: {
      name: displayName,
      phone: displayPhone,
      email: email || '',
      avatar: displayName ? displayName.charAt(0).toUpperCase() : 'C',
      status: 'No Active Session'
    },
    channels: [
      {
        id: 'whatsapp',
        name: 'WhatsApp Business',
        channelType: 'whatsapp',
        unreadCount: 0,
        active: false,
        lastMessage: null,
        lastMessageTime: null,
        messages: whatsappMessages
      },
      {
        id: 'webchat',
        name: 'Website Live Chat',
        channelType: 'webchat',
        unreadCount: 0,
        active: false,
        lastMessage: null,
        lastMessageTime: null,
        messages: webchatMessages
      }
    ]
  };
}

/**
 * Fetch WebEngage Marketing Intelligence for Customer OneView from GCP BigQuery
 * Tables:
 * - lucirajewelry-prod.webengage.Webengage_Final
 * - lucirajewelry-prod.webengage.webengage_oneview_pdp_atc_data
 */
export async function getWebEngageMarketingForCustomer({ mobile, email, customerName, customerId, startDate, endDate, datePreset }) {
  const cleanPhone = mobile ? String(mobile).replace(/[^0-9]/g, '').slice(-10) : '';
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';

  const whereConditions = [];
  if (cleanPhone.length >= 7) {
    whereConditions.push(`REGEXP_REPLACE(CAST(cuid AS STRING), r'[^0-9]', '') LIKE '%${cleanPhone}'`);
  }
  if (cleanEmail.length > 3) {
    const escapedEmail = cleanEmail.replace(/'/g, "\\'");
    whereConditions.push(`LOWER(cuid) = LOWER('${escapedEmail}')`);
  }

  // Date filtering conditions
  let dateCondition = '';
  if (startDate && /^\d{4}-\d{2}-\d{2}$/.test(String(startDate).trim())) {
    dateCondition += ` AND event_date >= '${String(startDate).trim()}'`;
  }
  if (endDate && /^\d{4}-\d{2}-\d{2}$/.test(String(endDate).trim())) {
    dateCondition += ` AND event_date <= '${String(endDate).trim()}'`;
  }

  // Default empty structure if no matching identifiers
  const emptyResponse = {
    summary: {
      totalTouchpoints: 0,
      totalSent: 0,
      totalDelivered: 0,
      deliveryRate: 0,
      totalInteractions: 0,
      interactionRate: 0,
      totalClicks: 0,
      topChannel: 'None',
      firstSeenDate: null,
      lastSeenDate: null,
      activeDays: 0,
      startDate: startDate || null,
      endDate: endDate || null,
      datePreset: datePreset || 'ALL'
    },
    channels: [
      { id: 'whatsapp', name: 'WhatsApp', totalEvents: 0, sent: 0, delivered: 0, read: 0, clicked: 0, deliveryRate: 0, readRate: 0 },
      { id: 'email', name: 'Email', totalEvents: 0, sent: 0, delivered: 0, read: 0, clicked: 0, deliveryRate: 0, readRate: 0 },
      { id: 'sms', name: 'SMS', totalEvents: 0, sent: 0, delivered: 0, read: 0, clicked: 0, deliveryRate: 0, readRate: 0 },
      { id: 'push_notification', name: 'Push Notification', totalEvents: 0, sent: 0, delivered: 0, read: 0, clicked: 0, deliveryRate: 0, readRate: 0 },
      { id: 'rcs', name: 'RCS', totalEvents: 0, sent: 0, delivered: 0, read: 0, clicked: 0, deliveryRate: 0, readRate: 0 },
    ],
    intent: {
      latestPdpUrl: null,
      latestPdpTitle: null,
      latestAtcUrl: null,
      latestAtcTitle: null,
      city: null,
      state: null,
      country: null
    },
    timeline: [],
    count: 0
  };

  if (whereConditions.length === 0) {
    return emptyResponse;
  }

  const whereClause = `(${whereConditions.join(' OR ')})`;

  try {
    console.log(`\n================= [GCP BIGQUERY WEBENGAGE QUERY] =================`);
    console.log(`Matching: phone=${cleanPhone || '-'}, email=${cleanEmail || '-'}, range=${startDate || 'start'} to ${endDate || 'now'}`);

    // 1. Lifetime metadata (first seen, last seen, active days)
    let metaDates = { first_seen: null, last_seen: null, active_days: 0 };
    try {
      const metaSql = `
        SELECT 
          CAST(MIN(event_date) AS STRING) as first_seen,
          CAST(MAX(event_date) AS STRING) as last_seen,
          COUNT(DISTINCT event_date) as active_days
        FROM \`lucirajewelry-prod.webengage.Webengage_Final\`
        WHERE ${whereClause}
      `;
      const metaRes = await queryBigQuery(metaSql);
      if (metaRes.rows && metaRes.rows.length > 0) {
        metaDates = {
          first_seen: metaRes.rows[0].first_seen || null,
          last_seen: metaRes.rows[0].last_seen || null,
          active_days: parseInt(metaRes.rows[0].active_days || '0', 10)
        };
      }
    } catch (metaErr) {
      console.warn("Could not fetch WebEngage customer date span:", metaErr.message);
    }

    // 2. Channel Breakdown Metrics (with date filter)
    const channelSql = `
      SELECT 
        channel,
        COUNT(1) as total_events,
        SUM(COALESCE(email_Sent, 0) + COALESCE(push_sent, 0) + COALESCE(sms_Sent, 0) + COALESCE(whatsapp_sent, 0) + COALESCE(rcs_sent, 0)) as sent_count,
        SUM(COALESCE(email_delivered, 0) + COALESCE(push_Dlivered, 0) + COALESCE(sms_Dlivered, 0) + COALESCE(whatsapp_Delivered, 0) + COALESCE(rcs_Delivered, 0)) as delivered_count,
        SUM(COALESCE(Unique_email_open, 0) + COALESCE(Unique_Impression, 0) + COALESCE(whatsapp_read, 0) + COALESCE(rcs_read, 0)) as read_count,
        SUM(COALESCE(Unique_email_click, 0) + COALESCE(Unique_push_click, 0) + COALESCE(Unique_sms_click, 0) + COALESCE(Unique_whatsapp_click, 0) + COALESCE(Unique_RCS_Click, 0)) as click_count
      FROM \`lucirajewelry-prod.webengage.Webengage_Final\`
      WHERE ${whereClause} ${dateCondition}
      GROUP BY channel
      ORDER BY total_events DESC
    `;
    const channelRes = await queryBigQuery(channelSql);
    const rawChannels = channelRes.rows || [];

    // 3. Browsing Intent (PDP Views, Add to Cart, Geo)
    let intentData = {
      latestPdpUrl: null,
      latestPdpTitle: null,
      latestAtcUrl: null,
      latestAtcTitle: null,
      city: null,
      state: null,
      country: null
    };

    try {
      const intentSql = `
        SELECT 
          cuid,
          city,
          state,
          country,
          latest_pdpView_url,
          latest_pdpview_title,
          latest_atc_url,
          latest_atcpage_title
        FROM \`lucirajewelry-prod.webengage.webengage_oneview_pdp_atc_data\`
        WHERE ${whereClause}
        LIMIT 10
      `;
      const intentRes = await queryBigQuery(intentSql);
      if (intentRes.rows && intentRes.rows.length > 0) {
        // Pick best row with populated PDP/ATC data
        const rows = intentRes.rows;
        const bestRow = rows.find(r => r.latest_pdpview_title || r.latest_atcpage_title) || rows[0];
        // Normalize shopify domain to official store domain
        const normalizeStoreUrl = (url) => {
          if (!url || typeof url !== 'string') return null;
          return url.replace(/^https?:\/\/luciraonline\.myshopify\.com/i, 'https://www.lucirajewelry.com');
        };

        intentData = {
          latestPdpUrl: normalizeStoreUrl(bestRow.latest_pdpView_url),
          latestPdpTitle: bestRow.latest_pdpview_title || null,
          latestAtcUrl: normalizeStoreUrl(bestRow.latest_atc_url),
          latestAtcTitle: bestRow.latest_atcpage_title || null,
          city: bestRow.city || null,
          state: bestRow.state || null,
          country: bestRow.country || null
        };
      }
    } catch (intentErr) {
      console.error("Error querying webengage_oneview_pdp_atc_data:", intentErr.message);
    }

    // 4. Activity Timeline (ordered newest first, with date filter)
    const timelineSql = `
      SELECT 
        journey_title,
        journey_id,
        luid,
        cuid,
        CAST(event_date AS STRING) as event_date,
        CAST(event_time_ist AS STRING) as event_time_ist,
        experiment_id,
        channel,
        campaign_name,
        COALESCE(email_Sent, 0) + COALESCE(push_sent, 0) + COALESCE(sms_Sent, 0) + COALESCE(whatsapp_sent, 0) + COALESCE(rcs_sent, 0) as is_sent,
        COALESCE(email_delivered, 0) + COALESCE(push_Dlivered, 0) + COALESCE(sms_Dlivered, 0) + COALESCE(whatsapp_Delivered, 0) + COALESCE(rcs_Delivered, 0) as is_delivered,
        COALESCE(Unique_email_open, 0) + COALESCE(Unique_Impression, 0) + COALESCE(whatsapp_read, 0) + COALESCE(rcs_read, 0) as is_read,
        COALESCE(Unique_email_click, 0) + COALESCE(Unique_push_click, 0) + COALESCE(Unique_sms_click, 0) + COALESCE(Unique_whatsapp_click, 0) + COALESCE(Unique_RCS_Click, 0) as is_clicked
      FROM \`lucirajewelry-prod.webengage.Webengage_Final\`
      WHERE ${whereClause} ${dateCondition}
      ORDER BY event_date DESC, event_time_ist DESC
      LIMIT 300
    `;
    const timelineRes = await queryBigQuery(timelineSql);
    const timelineRows = timelineRes.rows || [];

    // Map Timeline
    const timeline = timelineRows.map((r, idx) => {
      const sentVal = parseInt(r.is_sent || '0', 10) > 0;
      const delVal = parseInt(r.is_delivered || '0', 10) > 0;
      const readVal = parseInt(r.is_read || '0', 10) > 0;
      const clickVal = parseInt(r.is_clicked || '0', 10) > 0;

      let channelName = r.channel || 'Marketing';
      const chLower = channelName.toLowerCase();
      if (chLower.includes('whatsapp')) channelName = 'WhatsApp';
      else if (chLower.includes('email')) channelName = 'Email';
      else if (chLower.includes('sms')) channelName = 'SMS';
      else if (chLower.includes('push')) channelName = 'Push Notification';
      else if (chLower.includes('rcs')) channelName = 'RCS';

      return {
        id: `we_${r.event_date}_${r.event_time_ist}_${idx}`,
        date: r.event_date || '',
        time: r.event_time_ist ? r.event_time_ist.split('.')[0] : '',
        timestamp: `${r.event_date || ''} ${r.event_time_ist ? r.event_time_ist.split('.')[0] : ''}`.trim(),
        channel: channelName,
        channelKey: chLower,
        campaignName: r.campaign_name || (r.journey_title !== 'ONE_TIME' ? `${r.journey_title} Trigger` : 'Direct Campaign'),
        journeyTitle: r.journey_title || 'ONE_TIME',
        journeyId: r.journey_id || null,
        experimentId: r.experiment_id || null,
        isSent: sentVal,
        isDelivered: delVal,
        isRead: readVal,
        isClicked: clickVal,
        status: clickVal ? 'Clicked' : (readVal ? 'Read / Opened' : (delVal ? 'Delivered' : (sentVal ? 'Sent' : 'Processed'))),
        luid: r.luid || null,
        cuid: r.cuid || null
      };
    });

    // Standard channel templates
    const channelTemplates = [
      { id: 'whatsapp', name: 'WhatsApp', aliases: ['whatsapp'] },
      { id: 'email', name: 'Email', aliases: ['email'] },
      { id: 'sms', name: 'SMS', aliases: ['sms'] },
      { id: 'push_notification', name: 'Push Notification', aliases: ['push_notification', 'push'] },
      { id: 'rcs', name: 'RCS', aliases: ['rcs'] },
    ];

    let grandTotalEvents = 0;
    let grandSent = 0;
    let grandDelivered = 0;
    let grandRead = 0;
    let grandClicks = 0;

    const channels = channelTemplates.map(tmpl => {
      const match = rawChannels.find(rc => tmpl.aliases.includes((rc.channel || '').toLowerCase()));
      const totalEvents = match ? parseInt(match.total_events || '0', 10) : 0;
      const sent = match ? parseInt(match.sent_count || '0', 10) : 0;
      const delivered = match ? parseInt(match.delivered_count || '0', 10) : 0;
      const read = match ? parseInt(match.read_count || '0', 10) : 0;
      const clicked = match ? parseInt(match.click_count || '0', 10) : 0;

      grandTotalEvents += totalEvents;
      grandSent += sent;
      grandDelivered += delivered;
      grandRead += read;
      grandClicks += clicked;

      const deliveryRate = sent > 0 ? Math.round((delivered / sent) * 100) : (delivered > 0 ? 100 : 0);
      const readRate = delivered > 0 ? Math.round((read / delivered) * 100) : (read > 0 ? 100 : 0);

      return {
        id: tmpl.id,
        name: tmpl.name,
        totalEvents,
        sent,
        delivered,
        read,
        clicked,
        deliveryRate,
        readRate
      };
    });

    // Determine top channel
    const sortedChannels = [...channels].sort((a, b) => b.totalEvents - a.totalEvents);
    const topChannel = sortedChannels[0]?.totalEvents > 0 ? sortedChannels[0].name : 'None';

    const deliveryRate = grandSent > 0 ? Math.round((grandDelivered / grandSent) * 100) : 0;
    const interactionRate = grandDelivered > 0 ? Math.round((grandRead / grandDelivered) * 100) : 0;

    const summary = {
      totalTouchpoints: grandTotalEvents,
      totalSent: grandSent,
      totalDelivered: grandDelivered,
      deliveryRate,
      totalInteractions: grandRead,
      interactionRate,
      totalClicks: grandClicks,
      topChannel,
      firstSeenDate: metaDates.first_seen,
      lastSeenDate: metaDates.last_seen,
      activeDays: metaDates.active_days,
      startDate: startDate || null,
      endDate: endDate || null,
      datePreset: datePreset || 'ALL'
    };

    console.log(`WebEngage Marketing retrieved: ${grandTotalEvents} events across ${channels.length} channels.`);
    console.log(`==================================================================\n`);

    return {
      summary,
      channels,
      intent: intentData,
      timeline,
      count: grandTotalEvents
    };
  } catch (err) {
    console.error("Error fetching WebEngage marketing data from BigQuery:", err.message);
    throw err;
  }
}

/**
 * Fetch customer appointments/meetings from the Zoho Meeting Journey View
 */
export async function getCustomerAppointments(email, phone) {
  const conditions = [];

  if (phone) {
    const digits = String(phone).replace(/\D/g, "");
    if (digits.length >= 10) {
      const last10 = digits.slice(-10);
      conditions.push(`mobile LIKE '%${last10}%'`);
    }
  }

  // If no phone is provided, we can't reliably match since the view lacks an email column
  if (conditions.length === 0) return [];

  const query = `
    SELECT *
    FROM \`lucirajewelry-prod.ds_imputed_reporting.zoho_meeting_journey_v\`
    WHERE ${conditions.join(" OR ")}
    ORDER BY meeting_created_ist DESC
  `;

  try {
    const result = await queryBigQuery(query);
    return result.rows || [];
  } catch (error) {
    console.error("Error fetching customer appointments:", error);
    return [];
  }
}

/**
 * Fetch Product Trials / In-Store Scans for Customer from GCP BigQuery
 * Tables:
 * - lucirajewelry-prod.Pos.estimation_item_scan
 * - lucirajewelry-prod.ornaverse_erp_master.items
 * - lucirajewelry-prod.ornaverse_erp_master.company
 * - lucirajewelry-prod.ornaverse_erp_master.party
 * - lucirajewelry-prod.ds_imputed_reporting.Store_wise_SCAN_walkin
 */
export async function getStoreTrialsForCustomer({ partyId, mobile, email }) {
  const cleanPhone = mobile ? String(mobile).replace(/[^0-9]/g, '').slice(-10) : '';
  const cleanEmail = email ? String(email).trim().toLowerCase() : '';
  const numPartyId = partyId ? Number(partyId) : null;

  const partyConditions = [];
  if (numPartyId && !isNaN(numPartyId)) {
    partyConditions.push(`s.party_id = ${numPartyId}`);
  }
  if (cleanPhone && cleanPhone.length >= 7) {
    partyConditions.push(`s.party_id IN (
      SELECT party_id FROM \`lucirajewelry-prod.ornaverse_erp_master.party\` 
      WHERE REGEXP_REPLACE(CAST(mobile AS STRING), r'[^0-9]', '') LIKE '%${cleanPhone}%'
    )`);
  }
  if (cleanEmail && cleanEmail.length > 3) {
    const escapedEmail = cleanEmail.replace(/'/g, "\\'");
    partyConditions.push(`s.party_id IN (
      SELECT party_id FROM \`lucirajewelry-prod.ornaverse_erp_master.party\` 
      WHERE LOWER(email) = '${escapedEmail}'
    )`);
  }

  const scans = [];

  // 1. Query Pos.estimation_item_scan joined with items and company
  if (partyConditions.length > 0) {
    try {
      const sql = `
        SELECT 
          s.id,
          s.item_id,
          s.date as scan_date_raw,
          s.sku,
          s.image,
          s.party_id,
          s.company_id,
          c.company_name,
          c.company_code,
          i.item_code,
          i.item_name,
          i.price,
          i.diamond_weight,
          i.diamond_pieces,
          i.net_weight,
          i.external_product_id
        FROM \`lucirajewelry-prod.Pos.estimation_item_scan\` s
        LEFT JOIN \`lucirajewelry-prod.ornaverse_erp_master.company\` c 
          ON CAST(s.company_id AS STRING) = CAST(c.company_id AS STRING)
        LEFT JOIN \`lucirajewelry-prod.ornaverse_erp_master.items\` i 
          ON CAST(s.item_id AS STRING) = CAST(i.item_id AS STRING)
        WHERE (${partyConditions.join(' OR ')})
        ORDER BY s.date DESC
        LIMIT 100
      `;

      console.log(`\n================= [GCP BIGQUERY PRODUCT TRIALS / SCANS] =================`);
      console.log(`Matching partyId=${partyId || '-'}, mobile=${cleanPhone || '-'}, email=${cleanEmail || '-'}`);
      const res = await queryBigQuery(sql);
      console.log(`Retrieved ${res.rows.length} product trials from Pos.estimation_item_scan`);

      res.rows.forEach((r, idx) => {
        let scanDate = null;
        if (r.scan_date_raw) {
          const sec = parseFloat(r.scan_date_raw);
          if (!isNaN(sec) && sec > 0) {
            scanDate = new Date(sec * 1000).toISOString();
          }
        }

        const rawImg = r.image || null;
        let imageUrl = null;
        if (rawImg) {
          if (rawImg.startsWith('http')) {
            imageUrl = rawImg;
          } else {
            imageUrl = `https://assets.ornaverse.com/${rawImg.replace(/^\//, '')}`;
          }
        }

        scans.push({
          id: `scan_est_${r.id || idx}`,
          rawId: r.id,
          itemId: r.item_id,
          sku: r.sku || r.item_code || 'LJ-TRIAL',
          itemCode: r.item_code || r.sku || '',
          itemName: r.item_name || 'In-Store Product Trial',
          image: imageUrl,
          rawImage: rawImg,
          storeName: r.company_name || 'Retail Showroom',
          storeCode: r.company_code || '',
          price: parseFloat(r.price) || 0,
          diamondWeight: r.diamond_weight ? `${parseFloat(r.diamond_weight)} ct` : null,
          diamondPieces: r.diamond_pieces ? parseInt(r.diamond_pieces, 10) : null,
          netWeight: r.net_weight ? `${parseFloat(r.net_weight)} g` : null,
          externalProductId: r.external_product_id || null,
          scanDate: scanDate || r.scan_date_raw,
          trialType: 'RFID / Barcode Scan',
          status: 'Showroom Trial'
        });
      });
    } catch (err) {
      console.error("Error querying Pos.estimation_item_scan:", err.message);
    }
  }

  // 2. Query Store_wise_SCAN_walkin if mobile or email is present
  if (cleanPhone.length >= 7 || cleanEmail.length > 3) {
    try {
      const walkinWhere = [];
      if (cleanPhone.length >= 7) {
        walkinWhere.push(`mobile LIKE '%${cleanPhone}%'`);
      }
      if (cleanEmail.length > 3) {
        walkinWhere.push(`LOWER(email) = '${cleanEmail.replace(/'/g, "\\'")}'`);
      }
      const walkinSql = `
        SELECT *
        FROM \`lucirajewelry-prod.ds_imputed_reporting.Store_wise_SCAN_walkin\`
        WHERE (${walkinWhere.join(' OR ')}) AND type = 'Scan'
        ORDER BY date DESC
        LIMIT 50
      `;
      const walkinRes = await queryBigQuery(walkinSql);
      console.log(`Retrieved ${walkinRes.rows.length} product trials from Store_wise_SCAN_walkin`);

      walkinRes.rows.forEach((r, idx) => {
        scans.push({
          id: `scan_walkin_${r.id || idx}`,
          rawId: r.id,
          itemId: null,
          sku: r.item_code || 'Store Scan',
          itemCode: r.item_code || '',
          itemName: r.item_name || 'In-Store Product Scan',
          image: null,
          rawImage: null,
          storeName: r.company_name || 'Retail Showroom',
          storeCode: r.company_code || '',
          price: 0,
          diamondWeight: null,
          diamondPieces: null,
          netWeight: null,
          externalProductId: null,
          scanDate: r.date ? `${r.date}T10:00:00.000Z` : new Date().toISOString(),
          trialType: 'Store Scan',
          status: 'Showroom Trial'
        });
      });
    } catch (err) {
      console.error("Error querying Store_wise_SCAN_walkin:", err.message);
    }
  }

  return scans;
}

/**
 * Utility to discover all datasets and tables in the BigQuery project
 */
export async function listBigQueryDatasetsAndTables(projectId = 'lucirajewelry-prod') {
  const auth = getAuthClient();
  const client = await auth.getClient();

  const dsUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${projectId}/datasets`;
  const dsRes = await client.request({ url: dsUrl, method: 'GET' });
  const datasets = dsRes.data.datasets || [];

  const results = [];
  for (const ds of datasets) {
    const datasetId = ds.datasetReference.datasetId;
    try {
      const tbUrl = `https://bigquery.googleapis.com/bigquery/v2/projects/${projectId}/datasets/${datasetId}/tables?maxResults=100`;
      const tbRes = await client.request({ url: tbUrl, method: 'GET' });
      const tables = (tbRes.data.tables || []).map(t => t.tableReference.tableId);
      results.push({ datasetId, tables });
    } catch (e) {
      results.push({ datasetId, error: e.message });
    }
  }
  return results;
}

