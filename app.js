const express = require('express');
const path = require('path');
const fs = require('fs');
const { GoogleGenAI } = require('@google/genai');
const sqlite3 = require('sqlite3');
const { open } = require('sqlite');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Initialize Gemini Client
const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Global DB Connection reference
let db;

// Database Initialization - Self-contained setup
(async () => {
    try {
        db = await open({
            filename: path.join(__dirname, 'database.db'),
            driver: sqlite3.Database
        });
        
        await db.exec(`
            CREATE TABLE IF NOT EXISTS users (
                id TEXT PRIMARY KEY,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT,
                auth_provider TEXT DEFAULT 'local',
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP
            );

            CREATE TABLE IF NOT EXISTS recommendations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                user_id TEXT NOT NULL,
                book_title TEXT NOT NULL,
                author TEXT NOT NULL,
                status TEXT DEFAULT 'suggested', -- 'suggested', 'liked', 'disliked'
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY(user_id) REFERENCES users(id)
            );
        `);
        console.log("💾 SQLite Database initialized cleanly via app layer.");
    } catch (error) {
        console.error("❌ Database initialization failed:", error.message);
    }
})();

// In-Memory Session Storage to track questionnaire states
const chatSessions = {};

// The 7-Step Book Discovery Questionnaire Blueprint
const steps = {
    1: { key: "favorites", prompt: "Welcome to your book concierge! To start, what are some of your favorite authors or books?" },
    2: { key: "genre", prompt: "Excellent. What genre or genres are you currently in the mood for?" },
    3: { key: "traits", prompt: "What specific elements did you love about those books? (e.g., witty humor, dark emotional tone, vivid visual descriptions, etc.)" },
    4: { key: "format", prompt: "Do you prefer consuming books as traditional digital books (e-books) or audiobooks?" },
    5: { key: "narrator", prompt: "Since you enjoy audiobooks, do you have any favorite narrators, or a specific book where you absolutely loved the performance?" },
    6: { key: "account_opt", prompt: "Would you like to quickly create an account or link Google so I can remember your tastes, avoid duplicate suggestions, and cross off books you don't like? (Yes/No)" }
};

app.get('/api/chat', (req, res) => {
    res.json({ 
        message: "The chat endpoint is active. Please send a POST request with a sessionId and message payload to interact." 
    });
});

// Chat Entry Route
app.post('/api/chat', async (req, res) => {
    console.log("api chat");
    const { sessionId, message } = req.body;
    
    if (!sessionId) {
        return res.status(400).json({ error: "A unique sessionId is required to track the questionnaire state." });
    }

    // Initialize state if it's a fresh window session
    if (!chatSessions[sessionId]) {
        chatSessions[sessionId] = { currentStep: 1, answers: {}, historicalExclusions: [] };
        return res.json({ reply: steps[1].prompt });
    }

    const session = chatSessions[sessionId];
    const currentStepNum = session.currentStep;

    // Process and capture current step response
    if (currentStepNum <= 6) {
        const stepConfig = steps[currentStepNum];
        session.answers[stepConfig.key] = message;
        
        // Skip question 5 (narrator) if they explicitly rejected audiobooks in question 4
        if (currentStepNum === 4 && !message.toLowerCase().includes('audio')) {
            session.currentStep = 6; // Skip straight to account prompt
            return res.json({ reply: steps[6].prompt });
        }

        session.currentStep++;
        
        if (steps[session.currentStep]) {
            return res.json({ reply: steps[session.currentStep].prompt });
        }
    }

    // --- All Questionnaire Answers Captured. Trigger Gemini Inference ---
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

    const profileSummary = JSON.stringify(session.answers);
    const exclusionsSummary = JSON.stringify(session.historicalExclusions);

    // Direct Read and parse of instruct.json without try-catch wraps
    const rawConfig = fs.readFileSync(path.join(__dirname, 'instruct.json'), 'utf8');
    const parsedConfig = JSON.parse(rawConfig);
    
    const systemInstruction = parsedConfig.systemInstruction || "You are an expert book recommendation engine. You must output a raw valid JSON array containing exactly 3 book objects, containing exactly 'title', 'author', and 'reason' keys. Output no markdown formatting wrappers.";
    const promptTemplate = parsedConfig.promptTemplate || "Generate exactly 3 book recommendations based on this profile: ${profileSummary}. Exclude: ${historicalExclusions}";

    const aiPrompt = promptTemplate
        .replace('${profileSummary}', profileSummary)
        .replace('${historicalExclusions}', exclusionsSummary);

    // --- Retry Configuration Mechanism ---
    const maxRetries = 3;
    let currentDelay = 1500;
    let response;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`api chat (Attempt ${attempt}/${maxRetries})`);
            
            response = await ai.models.generateContent({
                model: "gemini-3-flash-preview", 
                contents: aiPrompt,
                config: {
                    systemInstruction: systemInstruction,
                    temperature: 0.7, 
                },
            });
            break;
        } catch (error) {
            const is503 = error.status === 503 || (error.error && error.error.code === 503) || error.message?.includes('503');
            if (is503 && attempt < maxRetries) {
                console.warn(`⚠️ Gemini model overloaded (503). Retrying in ${currentDelay}ms...`);
                await sleep(currentDelay);
                currentDelay *= 2;
                continue;
            }
            throw error;
        }
    }

    // --- Process Response & Enrich Data from Google Books API without AI ---
    try {
        let replyText = response.text || response.candidates?.[0]?.content?.parts?.[0]?.text;
        
        if (replyText.startsWith("```json")) {
            replyText = replyText.replace(/```json|```/g, "").trim();
        } else if (replyText.startsWith("```")) {
            replyText = replyText.replace(/```/g, "").trim();
        }

        const rawBooks = JSON.parse(replyText);
        
        // Clean titles of parentheses and heavy punctuation to keep the API stable
        const cleanedBooks = rawBooks.map(book => {
            let cleanTitle = book.title
                .replace(/\(.*?\)/g, "")  
                .replace(/\[.*?\]/g, "")  
                .replace(/[:\-–—.,!?]/g, "") 
                .replace(/\s+/g, " ")     
                .trim();

            return {
                originalTitle: book.title,
                cleanTitle: cleanTitle,
                author: book.author,
                reason: book.reason
            };
        });

        const querySegments = cleanedBooks.map(book => {
            return `(title:"${book.cleanTitle}" AND author:"${book.author}")`;
        });
        const combinedQuery = querySegments.join(' OR ');
        
        let searchDocs = [];
        try {
            // FIX: Added &fields=... to force Open Library to attach the hidden edition ISBN barcodes to the docs
            const searchUrl = `https://openlibrary.org/search.json?q=${encodeURIComponent(combinedQuery)}&fields=title,author_name,cover_i,isbn`;
            const apiRes = await fetch(searchUrl);
            const apiData = await apiRes.json();
            searchDocs = apiData.docs || [];
        } catch (apiErr) {
            console.error("Single-call Open Library search failed:", apiErr.message);
        }

        // Map recommendations against our newly forced barcode search items
        const enrichedBooks = cleanedBooks.map(book => {
            const matchedDoc = searchDocs.find(doc => 
                doc.title?.toLowerCase().includes(book.cleanTitle.toLowerCase())
            );
            console.log("matchedDoc", matchedDoc);
            let coverUrl = "[https://via.placeholder.com/120x180?text=No+Cover](https://via.placeholder.com/120x180?text=No+Cover)";
            let standardIsbn = null;

            if (matchedDoc) {
                if (matchedDoc.cover_i) {
                    coverUrl = `https://covers.openlibrary.org/b/id/${matchedDoc.cover_i}-M.jpg`;
                }
                // Now matchedDoc.isbn will reliably exist thanks to the fields filter parameter!
                if (matchedDoc.isbn && matchedDoc.isbn.length > 0) {
                    standardIsbn = matchedDoc.isbn.find(num => num.length === 13) || matchedDoc.isbn[0];
                }
            }

            const safeSearchTerm = `${book.cleanTitle} ${book.author}`.replace(/[\(\)]/g, "").trim();
            const fallbackQuery = encodeURIComponent(safeSearchTerm);
            
            // Generate clean product page direct lines using our retrieved barcode values
            const amazonUrl = standardIsbn ? `https://www.amazon.com/dp/${standardIsbn}` : `https://www.amazon.com/s?k=${fallbackQuery}`;
            const bnUrl = standardIsbn ? `https://www.barnesandnoble.com/w/?ean=${standardIsbn}` : `https://www.barnesandnoble.com/s/${fallbackQuery}`;

            return {
                title: book.originalTitle, 
                author: book.author,
                reason: book.reason,
                imageUrl: coverUrl,
                amazonUrl: amazonUrl,
                bnUrl: bnUrl
            };
        });

        const triggerSignupUI = session.answers.account_opt?.toLowerCase().startsWith('y') && !session.userId;

        res.json({ 
            isRecommendation: true,
            books: enrichedBooks,
            triggerSignup: triggerSignupUI,
            capturedPreferences: session.answers
        });

    } catch (error) {
        console.error("Enrichment Pipeline Error:", error.message || error);
        res.status(500).json({ reply: "An error occurred while compiling recommendations." });
    }

});

// Endpoint to persist initial user and recommendation records upon account generation
app.post('/api/auth/register-and-save', async (req, res) => {
    const { email, password, googleId, authProvider, initialBooks } = req.body;
    const generatedUserId = googleId || `usr_${Date.now()}`;

    try {
        await db.run(
            `INSERT INTO users (id, email, password_hash, auth_provider) VALUES (?, ?, ?, ?)`,
            [generatedUserId, email, password || null, authProvider || 'local']
        );

        if (initialBooks && Array.isArray(initialBooks)) {
            const stmt = await db.prepare(`INSERT INTO recommendations (user_id, book_title, author) VALUES (?, ?, ?)`);
            for (const book of initialBooks) {
                await stmt.run(generatedUserId, book.title, book.author);
            }
            await stmt.finalize();
        }

        res.json({ success: true, userId: generatedUserId, message: "Account created and reading data saved." });
    } catch (err) {
        console.error("DB Write Error:", err.message);
        res.status(500).json({ error: "Failed to create user record or save recommendations state." });
    }
});

module.exports = app;
