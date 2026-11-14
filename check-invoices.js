import dotenv from 'dotenv';
dotenv.config();
import { getOrnaverseToken } from './utils/posCustomerSync.js';

async function checkInvoices() {
  const token = await getOrnaverseToken();
  const res = await fetch("https://lucira.live.ornaverse.in/Services/POS/Invoice/List", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${token}`
    },
    body: JSON.stringify({
      ContainsText: "Harsh",
      Take: 10,
      Skip: 0
    })
  });
  const data = await res.json();
  console.log("Invoices for Harsh:", data.Entities?.map(e => ({
    party_id: e.party_id,
    party_name: e.party_name,
    invoice_no: e.invoice_no,
    document_no: e.document_no,
    document_date: e.document_date,
    net_amount: e.net_amount,
    total_amount: e.total_amount
  })));
}

checkInvoices().catch(console.error);
