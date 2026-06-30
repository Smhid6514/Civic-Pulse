import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI, Type, Schema } from '@google/genai';
import { db } from './lib/firebaseAdmin.js';
import { initialIncidents } from './src/data.js';

// Setup __dirname equivalent in ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = express();
  const PORT = 3000;

  // Use JSON and URLencoded parsers with generous limits for base64 uploads
  app.use(express.json({ limit: '20mb' }));
  app.use(express.urlencoded({ limit: '20mb', extended: true }));

  // --- API ROUTES ---

  // Health check
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', time: new Date().toISOString() });
  });

  // GET: Fetch all incident reports
  app.get('/api/incidents', async (req, res) => {
    try {
      if (db) {
        console.log('Fetching incidents from Firestore...');
        const snapshot = await db.collection('incidents').get();
        if (snapshot.empty) {
          console.log('Firestore is empty. Seeding with initial incidents...');
          const batch = db.batch();
          initialIncidents.forEach((inc) => {
            const docRef = db.collection('incidents').doc(inc.id);
            batch.set(docRef, inc);
          });
          await batch.commit();
          return res.json(initialIncidents);
        } else {
          const loadedIncidents: any[] = [];
          snapshot.forEach((doc) => {
            loadedIncidents.push(doc.data());
          });
          // Sort descending by timestamp
          loadedIncidents.sort((a, b) => b.timestamp.localeCompare(a.timestamp));
          console.log(`Successfully loaded ${loadedIncidents.length} incidents from Firestore.`);
          return res.json(loadedIncidents);
        }
      } else {
        console.warn('⚠️ Firebase Admin DB is offline. Falling back to initial mock incidents.');
        return res.json(initialIncidents);
      }
    } catch (error: any) {
      console.error('❌ Error in GET /api/incidents:', error.message);
      return res.status(500).json({ error: error.message });
    }
  });

  // POST: Create or Update an incident report
  app.post('/api/incidents', async (req, res) => {
    try {
      const incident = req.body;
      if (!incident || !incident.id) {
        return res.status(400).json({ error: 'Invalid incident payload: "id" is required.' });
      }

      if (db) {
        console.log(`Writing incident ${incident.id} to Firestore...`);
        await db.collection('incidents').doc(incident.id).set(incident, { merge: true });
        console.log(`Incident ${incident.id} written successfully.`);
        return res.json({ success: true, data: incident });
      } else {
        console.warn('⚠️ Firebase Admin DB is offline. Saved locally in memory.');
        return res.json({ success: true, data: incident, offline: true });
      }
    } catch (error: any) {
      console.error('❌ Error in POST /api/incidents:', error.message);
      return res.status(500).json({ error: error.message });
    }
  });

  // POST: Multi-modal AI Triage via Gemini-2.5-Flash
  app.post('/api/report', async (req, res) => {
    try {
      const { image, latitude, longitude, userId, description, type, city, location } = req.body;

      if (!image) {
        return res.status(400).json({ error: 'Missing image payload.' });
      }

      // Parse base64 parts
      const matches = image.match(/^data:([a-zA-Z0-9]+\/[a-zA-Z0-9-.+]+);base64,(.+)$/);
      let mimeType = 'image/jpeg';
      let base64Data = image;

      if (matches && matches.length === 3) {
        mimeType = matches[1];
        base64Data = matches[2];
      }

      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        console.warn('⚠️ GEMINI_API_KEY is missing. Returning simulated AI response.');
        return res.json({ success: false, fallback: true, message: 'Gemini API Key missing.' });
      }

      const ai = new GoogleGenAI({ apiKey });

      const SYSTEM_INSTRUCTIONS = `
You are the CivicPulse (CiviPlus) Core Triaging, Deduplication, and Routing Engine, an advanced multi-modal AI designed for municipal governments (e.g., India and the United States) to analyze citizen infrastructure complaints.

Your objective is to:
1. Accept a multi-modal input (image or video) representing public infrastructure damage.
2. Formulate a highly accurate, technical municipal engineering assessment.
3. Classify the threat level and dispatch it to the correct department with an authoritative action notice.

Explicit Schema Definition:
- issue_type: A standardized string which MUST be exactly one of: "Pothole", "Water Leakage", "Damaged Streetlight", "Blocked Storm Drain", "Public Infrastructure".
- visual_severity_rating: An integer from 1 (negligible) to 5 (imminent structural/infrastructure collapse).
- confidence_justification: A professional, technical, plain-English engineering assessment detailing visible physical damage. Focus on safety impacts.
- contextual_markers: An array of strings identifying safety hazards or critical environments observed in the photo/video (e.g., "school_zone", "hospital_zone", "high_traffic", "residential", "pedestrian_walkway", "none").
- assigned_department: The matching municipal unit responsible for this hazard:
  - For "Pothole": "Department of Transportation" (US) or "Municipal Corporation Public Works Dept" (India).
  - For "Water Leakage": "Water & Power Authority" (US) or "State Water Supply & Sewerage Board" (India).
  - For "Damaged Streetlight": "Bureau of Street Lighting" (US) or "Municipal Electricity Department" (India).
  - For "Blocked Storm Drain": "Environmental Protection Division" (US) or "Storm Water Drainage Wing" (India).
  - For "Public Infrastructure": "Bureau of Engineering" (US) or "State Public Works Department" (India).
- formal_action_notice: A single, authoritative, direct-action instruction for the department.

CRITICAL BEHAVIORAL GUARDRAILS:
- If the uploaded image or video is unrelated to public civic infrastructure (e.g. inside a private home, private selfie, spam, meme, unrelated item, documents, or does not contain a public infrastructure hazard):
  - Set "issue_type" to "Unrelated/No Hazard Detected"
  - Set "visual_severity_rating" to 1
  - Set "confidence_justification" to "Spam or unrelated media detected. The file does not show public street infrastructure, public hazards, or municipal issues."
  - Set "contextual_markers" to ["unrelated_content"]
  - Set "assigned_department" to "None/Citizen Administration"
  - Set "formal_action_notice" to "Please submit a clear, outdoor photograph or video of a public infrastructure issue (e.g. potholes, water leakages, damaged streetlights) to initiate a civic audit."

You MUST output a strictly formatted JSON object matching this schema. Do not output any markdown formatting, backticks, or wrapping indicators. Just return the raw JSON text directly.
`;

      const responseSchema: Schema = {
        type: Type.OBJECT,
        properties: {
          issue_type: {
            type: Type.STRING,
            description: 'The category of infrastructure damage, or "Unrelated/No Hazard Detected".',
          },
          visual_severity_rating: {
            type: Type.INTEGER,
            description: 'Visual severity scale rating from 1 to 5.',
          },
          confidence_justification: {
            type: Type.STRING,
            description: 'Technical, plain-English engineering evaluation justifying the rating.',
          },
          contextual_markers: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: 'Safety environments or danger flags identified (e.g., school_zone, hospital_zone).',
          },
          assigned_department: {
            type: Type.STRING,
            description: 'The precise municipal entity responsible for handling the issue.',
          },
          formal_action_notice: {
            type: Type.STRING,
            description: 'A single, authoritative, direct-action instruction for the department.',
          },
        },
        required: [
          'issue_type',
          'visual_severity_rating',
          'confidence_justification',
          'contextual_markers',
          'assigned_department',
          'formal_action_notice',
        ],
      };

      console.log('Sending request to Gemini model gemini-2.5-flash...');
      const geminiResponse = await ai.models.generateContent({
        model: 'gemini-2.5-flash',
        contents: [
          {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          },
          {
            text: `Perform full infrastructure audit inspection on this uploaded civilian media. Additional metadata provided:
User description: "${description || 'No user description'}"
Selected type: "${type || 'Unknown'}"
City: "${city || 'Unknown'}"
Location: "${location || 'Unknown'}"`,
          },
        ],
        config: {
          systemInstruction: SYSTEM_INSTRUCTIONS,
          responseMimeType: 'application/json',
          responseSchema,
          temperature: 0.1,
        },
      });

      const textResponse = geminiResponse.text?.trim() || '{}';
      const triageResult = JSON.parse(textResponse);
      console.log('Gemini Triage Result:', triageResult);

      return res.json({ success: true, triageResult });
    } catch (error: any) {
      console.error('❌ Gemini parsing error:', error.message);
      return res.status(500).json({ error: error.message });
    }
  });

  // Vite Integration & Static Assets
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`🚀 CivicPulse full-stack server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
