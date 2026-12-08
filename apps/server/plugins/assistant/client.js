// "assistant" plugin, browser side: entries in the menu of a selection (summarise, translate, improve, continue, ask),
// and a panel under the passage where the answer is written as it comes, to accept, insert below or discard.

const TEXTS = {
  en: {
    menu: "AI",
    summarize: "Summarise",
    translate: "Translate to…",
    improve: "Improve the writing",
    continue: "Continue",
    ask: "Ask…",
    titles: { summarize: "Summary", translate: "Translation", improve: "Improved writing", continue: "Continuation", ask: "Answer" },
    sentTo: "The selected text is sent to {name} ({model}).",
    sentToLocal: "The selected text is sent to the model at {host} ({model}).",
    notConfigured: "Not set up yet: an administrator has to give a key in Administration › Plugins.",
    usage: "{used} of {limit} requests used today.",
    language: "Language",
    languageHint: "English, Deutsch, 日本語…",
    question: "Your question about the selection",
    questionHint: "What are the dates mentioned? Is the tone too formal?…",
    send: "Send",
    sendTranslate: "Translate",
    writing: "Writing…",
    stop: "Stop",
    replace: "Replace",
    insertBelow: "Insert below",
    insert: "Insert",
    retry: "Try again",
    discard: "Discard",
    close: "Close",
    stopped: "Stopped.",
    empty: "The model gave no answer.",
    escape: "Esc to close",
    chat: "AI assistant",
    chatHello: "Ask anything about this page: a summary, what is left to do, a draft to add…",
    chatHint: "Ask about this page…",
    chatSent: "This page is sent to {name} ({model}) with each question.",
    chatSentLocal: "This page is sent to the model at {host} ({model}) with each question.",
    chatCut: "Only the beginning of the page is sent ({max} characters).",
    insertPage: "Insert in the page",
    copy: "Copy",
    copied: "Copied",
    newChat: "New conversation",
    you: "You",
    s1: "Summarise this page",
    s2: "What is left to do?",
    s3: "Suggest a plan for this page",
    s4: "Write a conclusion",
    searchLanguage: "Search a language…",
    recent: "Recent",
    allLanguages: "Languages",
    other: "Into “{q}”",
    model: "Model",
    s5: "Translate this page",
    pageTitle: "Translation of the page",
    replacePage: "Replace the page",
    context: "Selection",
    removeContext: "Leave the selection out",
    translateInto: "Translate this page into…",
    greeting: "How can I help today?",
    history: "Conversations",
    noHistory: "No earlier conversation yet.",
    deleteChat: "Delete this conversation",
    mention: "Mention a page",
    searchPages: "Search a page…",
    noPages: "No page found.",
    typeToSearch: "Type a page's name.",
    s6: "Analyse this page in depth",
    askAi: "Ask AI anything…",
    translateBtn: "Translate this page",
    sendBtn: "Send",
    thisPage: "This page",
  },
  fr: {
    menu: "IA",
    summarize: "Résumer",
    translate: "Traduire en…",
    improve: "Améliorer l'écriture",
    continue: "Continuer",
    ask: "Demander…",
    titles: { summarize: "Résumé", translate: "Traduction", improve: "Écriture améliorée", continue: "Suite", ask: "Réponse" },
    sentTo: "Le texte sélectionné est envoyé à {name} ({model}).",
    sentToLocal: "Le texte sélectionné est envoyé au modèle de {host} ({model}).",
    notConfigured: "Pas encore configuré : un administrateur doit donner une clé dans Administration › Plugins.",
    usage: "{used} demandes sur {limit} utilisées aujourd'hui.",
    language: "Langue",
    languageHint: "English, Deutsch, 日本語…",
    question: "Votre question sur la sélection",
    questionHint: "Quelles dates sont citées ? Le ton est-il trop formel ?…",
    send: "Envoyer",
    sendTranslate: "Traduire",
    writing: "Écriture…",
    stop: "Arrêter",
    replace: "Remplacer",
    insertBelow: "Insérer en dessous",
    insert: "Insérer",
    retry: "Réessayer",
    discard: "Ignorer",
    close: "Fermer",
    stopped: "Arrêté.",
    empty: "Le modèle n'a rien répondu.",
    escape: "Échap pour fermer",
    chat: "Assistant IA",
    chatHello: "Posez une question sur cette page : un résumé, ce qui reste à faire, un brouillon à ajouter…",
    chatHint: "Une question sur cette page…",
    chatSent: "Cette page est envoyée à {name} ({model}) avec chaque question.",
    chatSentLocal: "Cette page est envoyée au modèle de {host} ({model}) avec chaque question.",
    chatCut: "Seul le début de la page est envoyé ({max} caractères).",
    insertPage: "Insérer dans la page",
    copy: "Copier",
    copied: "Copié",
    newChat: "Nouvelle conversation",
    you: "Vous",
    s1: "Résume cette page",
    s2: "Qu'est-ce qui reste à faire ?",
    s3: "Propose un plan pour cette page",
    s4: "Écris une conclusion",
    searchLanguage: "Chercher une langue…",
    recent: "Récentes",
    allLanguages: "Langues",
    other: "En « {q} »",
    model: "Modèle",
    s5: "Traduire cette page",
    pageTitle: "Traduction de la page",
    replacePage: "Remplacer la page",
    context: "Sélection",
    removeContext: "Ne pas joindre la sélection",
    translateInto: "Traduire cette page en…",
    greeting: "Que puis-je faire pour vous ?",
    history: "Conversations",
    noHistory: "Pas encore d'autre conversation.",
    deleteChat: "Supprimer cette conversation",
    mention: "Mentionner une page",
    searchPages: "Chercher une page…",
    noPages: "Aucune page trouvée.",
    typeToSearch: "Tapez le nom d'une page.",
    s6: "Analyser cette page en profondeur",
    askAi: "Demandez ce que vous voulez à l'IA…",
    translateBtn: "Traduire cette page",
    sendBtn: "Envoyer",
    thisPage: "Cette page",
  },
  de: {
    menu: "KI",
    summarize: "Zusammenfassen",
    translate: "Übersetzen in…",
    improve: "Text verbessern",
    continue: "Fortsetzen",
    ask: "Fragen…",
    titles: { summarize: "Zusammenfassung", translate: "Übersetzung", improve: "Verbesserter Text", continue: "Fortsetzung", ask: "Antwort" },
    sentTo: "Der ausgewählte Text wird an {name} gesendet ({model}).",
    sentToLocal: "Der ausgewählte Text wird an das Modell unter {host} gesendet ({model}).",
    notConfigured: "Noch nicht eingerichtet: Unter Administration › Plugins muss ein Schlüssel eingegeben werden.",
    usage: "{used} von {limit} Anfragen heute verbraucht.",
    language: "Sprache",
    languageHint: "English, Français, 日本語…",
    question: "Ihre Frage zur Auswahl",
    questionHint: "Welche Daten werden genannt? Ist der Ton zu förmlich?…",
    send: "Senden",
    sendTranslate: "Übersetzen",
    writing: "Schreibt…",
    stop: "Stoppen",
    replace: "Ersetzen",
    insertBelow: "Darunter einfügen",
    insert: "Einfügen",
    retry: "Erneut versuchen",
    discard: "Verwerfen",
    close: "Schließen",
    stopped: "Gestoppt.",
    empty: "Das Modell hat nichts geantwortet.",
    escape: "Esc zum Schließen",
    chat: "KI-Assistent",
    chatHello: "Fragen Sie etwas zu dieser Seite: eine Zusammenfassung, was noch zu tun ist, einen Entwurf zum Einfügen…",
    chatHint: "Eine Frage zu dieser Seite…",
    chatSent: "Diese Seite wird mit jeder Frage an {name} gesendet ({model}).",
    chatSentLocal: "Diese Seite wird mit jeder Frage an das Modell unter {host} gesendet ({model}).",
    chatCut: "Nur der Anfang der Seite wird gesendet ({max} Zeichen).",
    insertPage: "In die Seite einfügen",
    copy: "Kopieren",
    copied: "Kopiert",
    newChat: "Neue Unterhaltung",
    you: "Sie",
    s1: "Fasse diese Seite zusammen",
    s2: "Was ist noch zu tun?",
    s3: "Schlage eine Gliederung für diese Seite vor",
    s4: "Schreibe ein Fazit",
    searchLanguage: "Sprache suchen…",
    recent: "Zuletzt",
    allLanguages: "Sprachen",
    other: "In „{q}“",
    model: "Modell",
    s5: "Diese Seite übersetzen",
    pageTitle: "Übersetzung der Seite",
    replacePage: "Seite ersetzen",
    context: "Auswahl",
    removeContext: "Auswahl nicht mitsenden",
    translateInto: "Diese Seite übersetzen in…",
    greeting: "Wobei kann ich heute helfen?",
    history: "Unterhaltungen",
    noHistory: "Noch keine frühere Unterhaltung.",
    deleteChat: "Diese Unterhaltung löschen",
    mention: "Eine Seite erwähnen",
    searchPages: "Seite suchen…",
    noPages: "Keine Seite gefunden.",
    typeToSearch: "Namen einer Seite eingeben.",
    s6: "Diese Seite gründlich analysieren",
    askAi: "Frag die KI…",
    translateBtn: "Diese Seite übersetzen",
    sendBtn: "Senden",
    thisPage: "Diese Seite",
  },
  es: {
    menu: "IA",
    summarize: "Resumir",
    translate: "Traducir al…",
    improve: "Mejorar la redacción",
    continue: "Continuar",
    ask: "Preguntar…",
    titles: { summarize: "Resumen", translate: "Traducción", improve: "Redacción mejorada", continue: "Continuación", ask: "Respuesta" },
    sentTo: "El texto seleccionado se envía a {name} ({model}).",
    sentToLocal: "El texto seleccionado se envía al modelo de {host} ({model}).",
    notConfigured: "Aún no configurado: un administrador debe introducir una clave en Administración › Plugins.",
    usage: "{used} de {limit} solicitudes usadas hoy.",
    language: "Idioma",
    languageHint: "English, Deutsch, 日本語…",
    question: "Su pregunta sobre la selección",
    questionHint: "¿Qué fechas se mencionan? ¿Es el tono demasiado formal?…",
    send: "Enviar",
    sendTranslate: "Traducir",
    writing: "Escribiendo…",
    stop: "Detener",
    replace: "Reemplazar",
    insertBelow: "Insertar debajo",
    insert: "Insertar",
    retry: "Reintentar",
    discard: "Descartar",
    close: "Cerrar",
    stopped: "Detenido.",
    empty: "El modelo no respondió nada.",
    escape: "Esc para cerrar",
    chat: "Asistente de IA",
    chatHello: "Pregunte lo que quiera sobre esta página: un resumen, lo que queda por hacer, un borrador para añadir…",
    chatHint: "Una pregunta sobre esta página…",
    chatSent: "Esta página se envía a {name} ({model}) con cada pregunta.",
    chatSentLocal: "Esta página se envía al modelo de {host} ({model}) con cada pregunta.",
    chatCut: "Solo se envía el principio de la página ({max} caracteres).",
    insertPage: "Insertar en la página",
    copy: "Copiar",
    copied: "Copiado",
    newChat: "Nueva conversación",
    you: "Usted",
    s1: "Resume esta página",
    s2: "¿Qué queda por hacer?",
    s3: "Propón un esquema para esta página",
    s4: "Escribe una conclusión",
    searchLanguage: "Buscar un idioma…",
    recent: "Recientes",
    allLanguages: "Idiomas",
    other: "Al «{q}»",
    model: "Modelo",
    s5: "Traducir esta página",
    pageTitle: "Traducción de la página",
    replacePage: "Reemplazar la página",
    context: "Selección",
    removeContext: "No incluir la selección",
    translateInto: "Traducir esta página al…",
    greeting: "¿En qué puedo ayudarte hoy?",
    history: "Conversaciones",
    noHistory: "Aún no hay otra conversación.",
    deleteChat: "Eliminar esta conversación",
    mention: "Mencionar una página",
    searchPages: "Buscar una página…",
    noPages: "No se encontró ninguna página.",
    typeToSearch: "Escribe el nombre de una página.",
    s6: "Analizar esta página a fondo",
    askAi: "Pregunta lo que quieras a la IA…",
    translateBtn: "Traducir esta página",
    sendBtn: "Enviar",
    thisPage: "Esta página",
  },
  it: {
    menu: "IA",
    summarize: "Riassumi",
    translate: "Traduci in…",
    improve: "Migliora la scrittura",
    continue: "Continua",
    ask: "Chiedi…",
    titles: { summarize: "Riassunto", translate: "Traduzione", improve: "Scrittura migliorata", continue: "Seguito", ask: "Risposta" },
    sentTo: "Il testo selezionato viene inviato a {name} ({model}).",
    sentToLocal: "Il testo selezionato viene inviato al modello su {host} ({model}).",
    notConfigured: "Non ancora configurato: un amministratore deve inserire una chiave in Amministrazione › Plugin.",
    usage: "{used} richieste su {limit} usate oggi.",
    language: "Lingua",
    languageHint: "English, Deutsch, 日本語…",
    question: "La tua domanda sulla selezione",
    questionHint: "Quali date sono citate? Il tono è troppo formale?…",
    send: "Invia",
    sendTranslate: "Traduci",
    writing: "Scrittura…",
    stop: "Interrompi",
    replace: "Sostituisci",
    insertBelow: "Inserisci sotto",
    insert: "Inserisci",
    retry: "Riprova",
    discard: "Scarta",
    close: "Chiudi",
    stopped: "Interrotto.",
    empty: "Il modello non ha risposto nulla.",
    escape: "Esc per chiudere",
    chat: "Assistente IA",
    chatHello: "Chiedi qualsiasi cosa su questa pagina: un riassunto, cosa resta da fare, una bozza da aggiungere…",
    chatHint: "Una domanda su questa pagina…",
    chatSent: "Questa pagina viene inviata a {name} ({model}) con ogni domanda.",
    chatSentLocal: "Questa pagina viene inviata al modello su {host} ({model}) con ogni domanda.",
    chatCut: "Viene inviato solo l'inizio della pagina ({max} caratteri).",
    insertPage: "Inserisci nella pagina",
    copy: "Copia",
    copied: "Copiato",
    newChat: "Nuova conversazione",
    you: "Tu",
    s1: "Riassumi questa pagina",
    s2: "Cosa resta da fare?",
    s3: "Proponi una struttura per questa pagina",
    s4: "Scrivi una conclusione",
    searchLanguage: "Cerca una lingua…",
    recent: "Recenti",
    allLanguages: "Lingue",
    other: "In «{q}»",
    model: "Modello",
    s5: "Traduci questa pagina",
    pageTitle: "Traduzione della pagina",
    replacePage: "Sostituisci la pagina",
    context: "Selezione",
    removeContext: "Non includere la selezione",
    translateInto: "Traduci questa pagina in…",
    greeting: "Come posso aiutarti oggi?",
    history: "Conversazioni",
    noHistory: "Ancora nessuna altra conversazione.",
    deleteChat: "Elimina questa conversazione",
    mention: "Menziona una pagina",
    searchPages: "Cerca una pagina…",
    noPages: "Nessuna pagina trovata.",
    typeToSearch: "Scrivi il nome di una pagina.",
    s6: "Analizza questa pagina a fondo",
    askAi: "Chiedi qualsiasi cosa all'IA…",
    translateBtn: "Traduci questa pagina",
    sendBtn: "Invia",
    thisPage: "Questa pagina",
  },
};

/** Languages offered for a translation (any other may be typed). */
const LANGUAGES = [
  "en",
  "zh-Hans",
  "zh-Hant",
  "ja",
  "ko",
  "fr",
  "de",
  "es",
  "it",
  "pt",
  "pt-BR",
  "nl",
  "pl",
  "sv",
  "da",
  "no",
  "fi",
  "cs",
  "hu",
  "ro",
  "bg",
  "el",
  "tr",
  "ru",
  "uk",
  "ar",
  "he",
  "fa",
  "hi",
  "bn",
  "th",
  "vi",
  "id",
  "ms",
];
const LAST_MODEL = "nootion-assistant-model";
const ERROR_MARK = "\u0000";
/** Longest page sent with a question (characters), as the server allows. */
const MAX_PAGE = 30000;
/** Conversations, per page, while the app is open. */
const chats = new Map();
const LAST_LANGUAGES = "nootion-assistant-languages";
const HISTORY = "nootion-assistant-history";

const CSS = `
.ai-panel { outline: none; }
.ai-head { display: flex; align-items: center; gap: 6px; font-weight: 600; margin-bottom: 6px; }
.ai-head .ai-state { font-weight: 400; color: #737373; font-size: 12px; }
.ai-answer p, .ai-answer ul, .ai-answer ol, .ai-answer blockquote { margin: 0 0 6px; }
.ai-answer ul { list-style: disc; padding-left: 22px; }
.ai-answer ol { list-style: decimal; padding-left: 22px; }
.ai-answer blockquote { border-left: 3px solid rgba(128,128,128,.4); padding-left: 10px; }
.ai-answer code { font-size: .9em; background: rgba(128,128,128,.15); border-radius: 4px; padding: 0 4px; }
.ai-answer .ai-h { font-weight: 600; }
.ai-answer .ai-math { font-family: KaTeX_Main, "Times New Roman", serif; font-style: italic; }
.ai-langs { border: 1px solid rgba(128,128,128,.3); border-radius: 8px; width: 100%; max-width: 360px; overflow: hidden; }
.ai-langs .ai-input { border: 0; border-bottom: 1px solid rgba(128,128,128,.25); border-radius: 0; width: 100%; padding: 7px 10px; }
.ai-langs .ai-input:focus { outline: none; }
.ai-lang-list { max-height: 240px; overflow-y: auto; padding: 4px; }
.ai-lang-sec { font-size: 11px; color: #737373; padding: 6px 8px 2px; }
.ai-lang { display: flex; width: 100%; gap: 8px; align-items: baseline; text-align: left; border: 0; background: transparent; color: inherit; font: inherit; font-size: 14px; padding: 5px 8px; border-radius: 6px; cursor: pointer; }
.ai-lang small { color: #8a8a8a; font-size: 12px; }
.ai-lang[aria-selected="true"], .ai-lang:hover { background: rgba(124,58,237,.1); }
.ai-model { border: 1px solid rgba(128,128,128,.3); border-radius: 6px; background: transparent; color: inherit; font: inherit; font-size: 12px; padding: 1px 4px; max-width: 220px; }
.ai-context { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; font-size: 12px; color: #737373; }
.ai-context span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; background: rgba(124,58,237,.08); border-radius: 6px; padding: 2px 8px; color: inherit; }
.ai-context button { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 14px; line-height: 1; }
.ai-answer { word-break: break-word; max-height: 50vh; overflow: auto; font-size: 15px; line-height: 1.6; }
.ai-answer:empty::before { content: "…"; color: #a3a3a3; }
.ai-error { color: #b91c1c; margin: 4px 0; }
.dark .ai-error { color: #f87171; }
.ai-form { display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
.ai-form label { font-size: 12px; color: #737373; width: 100%; }
.ai-input { flex: 1; min-width: 180px; border: 1px solid rgba(128,128,128,.35); border-radius: 6px; padding: 5px 8px; font: inherit; background: transparent; color: inherit; }
.ai-input:focus { outline: 2px solid #8b5cf6; outline-offset: -1px; }
.ai-actions { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.ai-btn { border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; border-radius: 6px; padding: 4px 10px; font: inherit; font-size: 13px; cursor: pointer; }
.ai-btn:hover { background: rgba(128,128,128,.12); }
.ai-btn:disabled { opacity: .5; cursor: default; }
.ai-btn.ai-primary { background: #7c3aed; border-color: #7c3aed; color: #fff; }
.ai-btn.ai-primary:hover { background: #6d28d9; }
.ai-note { margin-top: 8px; font-size: 12px; color: #737373; display: flex; gap: 8px; justify-content: space-between; flex-wrap: wrap; }
@keyframes ai-blink { 50% { opacity: 0; } }
.ai-cursor { display: inline-block; width: 7px; height: 1em; vertical-align: text-bottom; background: #8b5cf6; animation: ai-blink 1s steps(1) infinite; margin-left: 1px; }
@media (max-width: 640px) { .ai-btn { padding: 8px 12px; font-size: 14px; } .ai-answer { font-size: 16px; } }
.ai-chat { display: flex; flex-direction: column; height: 100%; font-size: 14px; position: relative; }
.ai-chat-head { position: relative; display: flex; align-items: center; gap: 2px; padding: 8px 8px 8px 10px; }
.ai-chat-title { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1; border: 0; background: transparent; color: inherit; font: inherit; font-weight: 600; padding: 4px 6px; border-radius: 6px; cursor: pointer; text-align: left; }
.ai-chat-title:hover { background: rgba(128,128,128,.1); }
.ai-chat-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-caret { color: #8a8a8a; font-size: 11px; }
.ai-icon-btn { border: 0; background: transparent; color: #6b6b6b; font: inherit; font-size: 15px; line-height: 1; min-width: 28px; height: 28px; padding: 0 6px; border-radius: 6px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; }
.ai-icon-btn:hover { background: rgba(128,128,128,.12); color: inherit; }
.ai-icon-btn:disabled { opacity: .4; cursor: default; }
.dark .ai-icon-btn { color: #a3a3a3; }
.ai-menu { position: absolute; z-index: 5; background: #fff; border: 1px solid rgba(128,128,128,.25); border-radius: 10px; box-shadow: 0 10px 30px rgba(0,0,0,.12); padding: 4px; max-height: 360px; overflow-y: auto; }
.dark .ai-menu { background: #1f1f1f; }
.ai-history { top: 44px; left: 10px; right: 10px; }
.ai-pages { bottom: calc(100% - 4px); left: 12px; right: 12px; }
.ai-menu-sec { font-size: 11px; color: #8a8a8a; padding: 6px 8px 4px; }
.ai-menu-empty { font-size: 13px; color: #8a8a8a; padding: 8px; }
.ai-menu-row { display: flex; align-items: center; border-radius: 6px; }
.ai-menu-row:hover, .ai-menu-row.ai-on { background: rgba(128,128,128,.1); }
.ai-menu-item { display: flex; flex-direction: column; align-items: flex-start; gap: 1px; flex: 1; min-width: 0; width: 100%; border: 0; background: transparent; color: inherit; font: inherit; font-size: 13px; text-align: left; padding: 6px 8px; border-radius: 6px; cursor: pointer; }
.ai-pages .ai-menu-item.ai-on { background: rgba(128,128,128,.12); }
.ai-menu-item small { color: #8a8a8a; font-size: 11px; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-menu-title { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-menu-del { visibility: hidden; }
.ai-menu-row:hover .ai-menu-del { visibility: visible; }
.ai-menu-input { width: 100%; border: 0; border-bottom: 1px solid rgba(128,128,128,.2); background: transparent; color: inherit; font: inherit; font-size: 13px; padding: 6px 8px 8px; margin-bottom: 4px; outline: none; }
.ai-chat-list { flex: 1; overflow-y: auto; padding: 8px 16px 12px; display: flex; flex-direction: column; gap: 12px; }
.ai-empty { margin-top: auto; padding: 0 2px 4px; }
.ai-avatar { width: 44px; height: 44px; border-radius: 50%; border: 1px solid rgba(128,128,128,.25); display: flex; align-items: center; justify-content: center; font-size: 22px; box-shadow: 0 2px 8px rgba(0,0,0,.06); margin-bottom: 12px; }
.ai-greeting { font-size: 17px; font-weight: 600; margin-bottom: 8px; }
.ai-suggestions { display: flex; flex-direction: column; }
.ai-suggestion { display: flex; align-items: center; gap: 10px; border: 0; background: transparent; color: inherit; font: inherit; font-size: 14px; text-align: left; padding: 6px 6px; margin: 0 -6px; border-radius: 6px; cursor: pointer; }
.ai-suggestion:hover { background: rgba(128,128,128,.1); }
.ai-suggestion:disabled { opacity: .5; cursor: default; }
.ai-suggestion-icon { width: 22px; white-space: nowrap; letter-spacing: -1px; text-align: center; color: #6b6b6b; font-size: 13px; flex: none; }
.ai-msg-user { align-self: flex-end; max-width: 85%; background: rgba(128,128,128,.12); border-radius: 12px; padding: 6px 11px; white-space: pre-wrap; word-break: break-word; }
.ai-msg-bot { align-self: stretch; max-width: 100%; }
.ai-msg-bot .ai-answer { font-size: 14px; max-height: none; overflow: visible; }
.ai-msg-bot .ai-state { color: #737373; font-size: 12px; }
.ai-msg-tools { display: flex; gap: 4px; margin-top: 4px; flex-wrap: wrap; }
.ai-msg-tools .ai-btn { font-size: 12px; padding: 2px 8px; }
.ai-hello { color: #737373; margin-bottom: 6px; }
.ai-chat-foot { position: relative; padding: 6px 12px 10px; }
.ai-composer { border: 1px solid rgba(128,128,128,.3); border-radius: 12px; padding: 8px 8px 6px 10px; box-shadow: 0 1px 4px rgba(0,0,0,.04); background: inherit; }
.ai-composer:focus-within { border-color: rgba(128,128,128,.55); }
.ai-composer textarea { width: 100%; border: 0; outline: none; resize: none; background: transparent; color: inherit; font: inherit; max-height: 160px; min-height: 22px; padding: 2px 0; }
.ai-chips-row { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.ai-ref { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; border: 1px solid rgba(128,128,128,.3); border-radius: 6px; padding: 1px 4px 1px 6px; font-size: 12px; color: #555; }
.dark .ai-ref { color: #c4c4c4; }
.ai-ref-text { min-width: 0; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-ref button { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 13px; line-height: 1; padding: 0 2px; }
.ai-composer-bar { display: flex; align-items: center; gap: 2px; margin-top: 4px; }
.ai-composer-bar .ai-icon-btn { font-size: 13px; }
.ai-composer-bar .ai-model { border: 0; color: #6b6b6b; font-size: 12px; background: transparent; cursor: pointer; max-width: 150px; }
.ai-send { width: 28px; height: 28px; border-radius: 50%; border: 0; background: #2383e2; color: #fff; font-size: 15px; line-height: 1; cursor: pointer; margin-left: 4px; }
.ai-send:disabled { background: rgba(128,128,128,.25); cursor: default; }
.ai-chat-note { margin-top: 6px; font-size: 11px; color: #8a8a8a; line-height: 1.4; }
@media (max-width: 640px) { .ai-chat { font-size: 16px; } .ai-composer textarea { font-size: 16px; } }
`;

/**
 * A light preview of the Markdown being written: headings, lists, quotes, bold, italics, code. Built as React elements
 * (never as HTML), so nothing the model writes can run in the page. The page gets real blocks once accepted.
 */
function preview(h, text) {
  const inline = (s, key) => {
    const out = [];
    const re = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\$[^$\s](?:[^$\n]*[^$\s])?\$|\*[^*\s][^*]*\*|_[^_\s][^_]*_)/g;
    let last = 0;
    let m;
    let i = 0;
    while ((m = re.exec(s))) {
      if (m.index > last) out.push(s.slice(last, m.index));
      const t = m[0];
      const k = `${key}-${i++}`;
      if (t.startsWith("**") || t.startsWith("__")) out.push(h("strong", { key: k }, t.slice(2, -2)));
      else if (t.startsWith("`")) out.push(h("code", { key: k }, t.slice(1, -1)));
      else if (t.startsWith("$")) out.push(h("span", { key: k, className: "ai-math" }, t.slice(1, -1)));
      else out.push(h("em", { key: k }, t.slice(1, -1)));
      last = m.index + t.length;
    }
    if (last < s.length) out.push(s.slice(last));
    return out;
  };
  const blocks = [];
  let list = null;
  const flush = () => {
    if (list) blocks.push(h(list.ordered ? "ol" : "ul", { key: `l${blocks.length}` }, list.items));
    list = null;
  };
  text.split("\n").forEach((line, n) => {
    const item = /^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      const ordered = !item[1];
      if (!list || list.ordered !== ordered) (flush(), (list = { ordered, items: [] }));
      list.items.push(h("li", { key: n }, inline(item[3], n)));
      return;
    }
    flush();
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) blocks.push(h("p", { key: n, className: "ai-h" }, inline(heading[2], n)));
    else if (/^>\s?/.test(line)) blocks.push(h("blockquote", { key: n }, inline(line.replace(/^>\s?/, ""), n)));
    else if (line.trim()) blocks.push(h("p", { key: n }, inline(line, n)));
  });
  flush();
  return blocks;
}

const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

export async function activate(nootion) {
  const { React } = nootion;
  const h = React.createElement;
  const T = TEXTS[nootion.locale] ?? TEXTS.en;
  let info = null;
  const refresh = () =>
    nootion
      .api("/info")
      .then((i) => (info = i))
      .catch(() => {});
  await refresh();

  if (!document.getElementById("nootion-assistant-css")) {
    const style = document.createElement("style");
    style.id = "nootion-assistant-css";
    style.textContent = CSS;
    document.head.appendChild(style);
  }

  /** Where the text goes, said before anything is sent. */
  const destination = () => {
    if (!info) return null;
    if (!info.configured) return T.notConfigured;
    const where = fill(info.local ? T.sentToLocal : T.sentTo, { name: info.provider, host: info.host, model: chosenModel() ?? info.model });
    return info.limit ? `${where} ${fill(T.usage, { used: info.used, limit: info.limit })}` : where;
  };

  const shown = (n) => {
    try {
      return new Intl.DisplayNames([nootion.locale], { type: "language" }).of(n) ?? n;
    } catch {
      return n;
    }
  };
  /** Its own name ("日本語"), and its English name, which the model is given. */
  const native = (code) => {
    try {
      return new Intl.DisplayNames([code], { type: "language" }).of(code) ?? code;
    } catch {
      return code;
    }
  };
  const english = (code) => {
    try {
      return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
    } catch {
      return code;
    }
  };
  const store = {
    get: (k, fallback) => {
      try {
        return JSON.parse(localStorage.getItem(k) ?? "null") ?? fallback;
      } catch {
        return fallback;
      }
    },
    set: (k, v) => {
      try {
        localStorage.setItem(k, JSON.stringify(v));
      } catch {
        // Not remembered: no matter.
      }
    },
  };
  /** Languages chosen lately, newest first: offered on top, never chosen in advance. */
  const recentLanguages = () =>
    store
      .get(LAST_LANGUAGES, [])
      .filter((l) => l && typeof l.name === "string")
      .slice(0, 3);
  const remember = (lang) => store.set(LAST_LANGUAGES, [lang, ...recentLanguages().filter((l) => l.name !== lang.name)].slice(0, 3));

  // The models the service offers, read once; the one chosen is remembered on this device.
  let modelList = null;
  const loadModels = () =>
    (modelList ??= nootion.api("/models").catch(() => {
      modelList = null;
      return { models: [], default: info?.model };
    }));
  const chosenModel = () => {
    const m = store.get(LAST_MODEL, null);
    return typeof m === "string" && m ? m : undefined;
  };

  /** Reads the streamed answer; calls onText with all the text so far, and returns { text, error }. */
  async function stream(body, signal, onText) {
    const res = await nootion.fetch("/run", { method: "POST", body, signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let all = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      all += decoder.decode(value, { stream: true });
      const cut = all.indexOf(ERROR_MARK);
      onText(cut >= 0 ? all.slice(0, cut) : all);
    }
    all += decoder.decode();
    const cut = all.indexOf(ERROR_MARK);
    return cut >= 0 ? { text: all.slice(0, cut), error: all.slice(cut + 1) } : { text: all, error: null };
  }

  /** A list of languages to search, with the recent ones on top and none chosen in advance; another may be typed. */
  function LanguagePicker({ onPick, onCancel }) {
    const [query, setQuery] = React.useState("");
    const [active, setActive] = React.useState(0);
    const box = React.useRef(null);
    React.useEffect(() => box.current?.focus({ preventScroll: true }), []);
    const all = React.useMemo(() => LANGUAGES.map((code) => ({ code, label: shown(code), native: native(code), name: english(code) })), []);
    const q = query.trim().toLowerCase();
    const match = (l) => !q || [l.label, l.native, l.name, l.code].some((x) => String(x).toLowerCase().includes(q));
    const recent = q ? [] : recentLanguages();
    const found = all.filter(match);
    const items = [
      ...recent.map((l) => ({ ...l, key: `r-${l.name}` })),
      ...found.map((l) => ({ ...l, key: l.code })),
      ...(q && !found.length ? [{ key: "other", label: fill(T.other, { q: query.trim() }), name: query.trim(), native: "" }] : []),
    ];
    const choose = (l) => {
      const lang = { name: l.name, label: l.key === "other" ? l.name : l.label };
      remember(lang);
      onPick(lang);
    };
    const onKey = (e) => {
      if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(items.length - 1, a + 1)));
      else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
      else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
        e.preventDefault();
        if (items[active]) choose(items[active]);
      } else if (e.key === "Escape" && onCancel) (e.preventDefault(), e.stopPropagation(), onCancel());
    };
    React.useEffect(() => {
      box.current?.parentElement?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }, [active]);
    const row = (l, i) =>
      h(
        "button",
        {
          key: l.key,
          type: "button",
          role: "option",
          className: "ai-lang",
          "data-index": i,
          "aria-selected": i === active,
          onMouseEnter: () => setActive(i),
          onClick: () => choose(l),
        },
        h("span", null, l.label),
        l.native && l.native !== l.label && h("small", null, l.native),
      );
    return h(
      "div",
      { className: "ai-langs" },
      h("input", {
        ref: box,
        className: "ai-input",
        value: query,
        placeholder: T.searchLanguage,
        "aria-label": T.language,
        role: "combobox",
        "aria-expanded": true,
        onChange: (e) => (setQuery(e.target.value), setActive(0)),
        onKeyDown: onKey,
        autoComplete: "off",
      }),
      h(
        "div",
        { className: "ai-lang-list", role: "listbox", "aria-label": T.language },
        recent.length > 0 && h("div", { className: "ai-lang-sec" }, T.recent),
        items.slice(0, recent.length).map((l, i) => row(l, i)),
        recent.length > 0 && h("div", { className: "ai-lang-sec" }, T.allLanguages),
        items.slice(recent.length).map((l, i) => row(l, i + recent.length)),
      ),
    );
  }

  /** The model that answers, among those the service offers; remembered on this device. */
  function ModelSelect() {
    const [list, setList] = React.useState(null);
    const [value, setValue] = React.useState(chosenModel);
    React.useEffect(() => {
      let live = true;
      void loadModels().then((r) => live && setList(r));
      return () => {
        live = false;
      };
    }, []);
    if (!list || list.models.length < 2) return null;
    const current = value && list.models.includes(value) ? value : list.default;
    return h(
      "select",
      {
        className: "ai-model",
        "aria-label": T.model,
        title: T.model,
        value: current,
        onChange: (e) => {
          const v = e.target.value === list.default ? null : e.target.value;
          store.set(LAST_MODEL, v);
          setValue(v ?? undefined);
        },
      },
      list.models.map((m) => h("option", { key: m, value: m }, m)),
    );
  }

  function Suggestion({ ctx, panel, action }) {
    const needs = action === "translate" ? "language" : action === "ask" ? "question" : null;
    const [phase, setPhase] = React.useState(needs ? "input" : "running");
    const [value, setValue] = React.useState("");
    const [languageLabel, setLanguageLabel] = React.useState("");
    const [answer, setAnswer] = React.useState("");
    const [error, setError] = React.useState(null);
    const [busy, setBusy] = React.useState(false);
    const controller = React.useRef(null);
    const root = React.useRef(null);
    const input = React.useRef(null);

    const run = React.useCallback(
      async (extra) => {
        controller.current?.abort();
        const c = new AbortController();
        controller.current = c;
        setPhase("running");
        setAnswer("");
        setError(null);
        try {
          const result = await stream(
            { action, text: ctx.text, content: ctx.content, pageId: ctx.pageId, model: chosenModel(), ...extra },
            c.signal,
            setAnswer,
          );
          if (c.signal.aborted) return;
          setAnswer(result.text);
          setError(result.error ?? (result.text.trim() ? null : T.empty));
        } catch (e) {
          if (c.signal.aborted) return;
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          if (controller.current === c) controller.current = null;
          void refresh();
        }
        setPhase("done");
      },
      [action, ctx],
    );
    const extra = () => (needs === "language" ? { language: value.trim() } : needs === "question" ? { question: value.trim() } : {});

    React.useEffect(() => {
      if (!needs) void run({});
      (input.current ?? root.current)?.focus({ preventScroll: true });
      return () => controller.current?.abort();
    }, []);
    // Once written, the main button takes the keyboard (Enter accepts, Esc discards).
    React.useEffect(() => {
      if (phase === "done") root.current?.querySelector(".ai-primary")?.focus({ preventScroll: true });
    }, [phase]);

    const submit = (e) => {
      e?.preventDefault();
      if (!value.trim()) return;
      void run(extra());
    };
    const stop = () => {
      controller.current?.abort();
      controller.current = null;
      setError(answer.trim() ? null : T.stopped);
      setPhase("done");
    };
    /** Puts the answer in the page, as blocks (lists, headings…) when the server can read its Markdown. */
    const put = async (how) => {
      setBusy(true);
      let content = answer.trim();
      try {
        const res = await nootion.api("/content", { method: "POST", body: { text: content } });
        if (Array.isArray(res.content) && res.content.length) content = res.content;
      } catch {
        // Plain text then.
      }
      if (panel.open) panel[how](content);
    };

    const title = T.titles[action] + (action === "translate" && phase !== "input" && languageLabel ? ` · ${languageLabel}` : "");
    const head = h(
      "div",
      { className: "ai-head" },
      h("span", { "aria-hidden": true }, "✨"),
      h("span", null, title),
      phase === "running" && h("span", { className: "ai-state", role: "status" }, T.writing),
    );

    let bodyPart;
    if (phase === "input" && needs === "language") {
      bodyPart = h(
        "div",
        { className: "ai-form" },
        h(LanguagePicker, {
          onPick: (lang) => {
            setValue(lang.name);
            setLanguageLabel(lang.label);
            void run({ language: lang.name });
          },
          onCancel: () => panel.close(),
        }),
        h("button", { type: "button", className: "ai-btn", onClick: () => panel.close() }, T.close),
      );
    } else if (phase === "input") {
      bodyPart = h(
        "form",
        { className: "ai-form", onSubmit: submit },
        h("label", { htmlFor: "ai-input" }, needs === "language" ? T.language : T.question),
        needs === "language"
          ? null
          : h("input", {
              id: "ai-input",
              ref: input,
              className: "ai-input",
              value,
              placeholder: T.questionHint,
              onChange: (e) => setValue(e.target.value),
              autoComplete: "off",
            }),
        h("button", { type: "submit", className: "ai-btn ai-primary", disabled: !value.trim() }, needs === "language" ? T.sendTranslate : T.send),
        h("button", { type: "button", className: "ai-btn", onClick: () => panel.close() }, T.close),
      );
    } else {
      const answerBox = h(
        "div",
        { className: "ai-answer", "aria-live": "polite" },
        preview(h, answer),
        phase === "running" && h("span", { className: "ai-cursor", "aria-hidden": true }),
      );
      const ok = phase === "done" && answer.trim() && !busy;
      const buttons =
        phase === "running"
          ? [h("button", { key: "stop", type: "button", className: "ai-btn", onClick: stop }, T.stop)]
          : action === "continue"
            ? [
                h("button", { key: "insert", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("insertAfter") }, T.insert),
                h("button", { key: "retry", type: "button", className: "ai-btn", onClick: () => run(extra()) }, T.retry),
                h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
              ]
            : action === "improve" || action === "translate"
              ? [
                  h("button", { key: "replace", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("replace") }, T.replace),
                  h("button", { key: "below", type: "button", className: "ai-btn", disabled: !ok, onClick: () => put("insertBelow") }, T.insertBelow),
                  h("button", { key: "retry", type: "button", className: "ai-btn", onClick: () => run(extra()) }, T.retry),
                  h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
                ]
              : [
                  h(
                    "button",
                    { key: "below", type: "button", className: "ai-btn ai-primary", disabled: !ok, onClick: () => put("insertBelow") },
                    T.insertBelow,
                  ),
                  h("button", { key: "replace", type: "button", className: "ai-btn", disabled: !ok, onClick: () => put("replace") }, T.replace),
                  h("button", { key: "retry", type: "button", className: "ai-btn", onClick: () => run(extra()) }, T.retry),
                  h("button", { key: "discard", type: "button", className: "ai-btn", onClick: () => panel.close() }, T.discard),
                ];
      bodyPart = h(
        React.Fragment,
        null,
        (answer || phase === "running") && answerBox,
        error && h("div", { className: "ai-error", role: "alert" }, error),
        h("div", { className: "ai-actions" }, buttons),
      );
    }
    return h(
      "div",
      { className: "ai-panel", ref: root, tabIndex: -1, "data-assistant": action },
      head,
      bodyPart,
      h("div", { className: "ai-note" }, h("span", null, destination()), h(ModelSelect), h("span", null, T.escape)),
    );
  }

  // Conversations kept in this browser, for this user, newest first.
  const HISTORY_MAX = 30;
  const historyKey = () => `${HISTORY}:${info?.user ?? ""}`;
  const loadHistory = () => store.get(historyKey(), []).filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages));
  const saveChat = (chat) => {
    // Only what was said: messages still being written, or failed, are not kept.
    const messages = chat.messages
      .filter((m) => !m.pending && m.content)
      .map(({ role, content, page }) => ({ role, content: content.slice(0, 20000), ...(page ? { page } : {}) }));
    const rest = loadHistory().filter((c) => c.id !== chat.id);
    if (!messages.length) return store.set(historyKey(), rest);
    store.set(historyKey(), [{ ...chat, messages, at: Date.now() }, ...rest].slice(0, HISTORY_MAX));
  };
  const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const when = (at) => {
    const d = new Date(at);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString(nootion.locale, { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString(nootion.locale, { month: "short", day: "numeric" });
  };

  /** Earlier conversations, to open one again (any page's) or delete it. */
  function HistoryMenu({ current, onOpen, onClose }) {
    const [items, setItems] = React.useState(loadHistory);
    const ref = React.useRef(null);
    React.useEffect(() => {
      const away = (e) => !ref.current?.contains(e.target) && onClose();
      document.addEventListener("mousedown", away);
      return () => document.removeEventListener("mousedown", away);
    }, []);
    return h(
      "div",
      { className: "ai-menu ai-history", ref, role: "menu", "aria-label": T.history },
      h("div", { className: "ai-menu-sec" }, T.history),
      !items.length && h("div", { className: "ai-menu-empty" }, T.noHistory),
      items.map((c) =>
        h(
          "div",
          { key: c.id, className: `ai-menu-row ${c.id === current ? "ai-on" : ""}` },
          h(
            "button",
            { type: "button", role: "menuitem", className: "ai-menu-item", onClick: () => onOpen(c) },
            h("span", { className: "ai-menu-title" }, c.title || T.newChat),
            h("small", null, [c.pageTitle, when(c.at)].filter(Boolean).join(" · ")),
          ),
          h(
            "button",
            {
              type: "button",
              className: "ai-icon-btn ai-menu-del",
              title: T.deleteChat,
              "aria-label": T.deleteChat,
              onClick: () => {
                store.set(
                  historyKey(),
                  loadHistory().filter((x) => x.id !== c.id),
                );
                setItems(loadHistory());
              },
            },
            "×",
          ),
        ),
      ),
    );
  }

  /** Pages of the workspace to refer to in a question, found as their name is typed. */
  function PageSearch({ onPick, onClose }) {
    const [q, setQ] = React.useState("");
    const [found, setFound] = React.useState(null);
    const [active, setActive] = React.useState(0);
    const ref = React.useRef(null);
    React.useEffect(() => {
      ref.current?.querySelector("input")?.focus();
      const away = (e) => !ref.current?.contains(e.target) && onClose();
      document.addEventListener("mousedown", away);
      return () => document.removeEventListener("mousedown", away);
    }, []);
    React.useEffect(() => {
      if (!q.trim()) return setFound(null);
      let live = true;
      const timer = setTimeout(
        () =>
          void nootion
            .api(`/pages?q=${encodeURIComponent(q.trim())}`)
            .then((r) => live && (setFound(r.pages ?? []), setActive(0)))
            .catch(() => live && setFound([])),
        200,
      );
      return () => {
        live = false;
        clearTimeout(timer);
      };
    }, [q]);
    const list = found ?? [];
    return h(
      "div",
      { className: "ai-menu ai-pages", ref },
      h("input", {
        className: "ai-menu-input",
        value: q,
        placeholder: T.searchPages,
        "aria-label": T.mention,
        onChange: (e) => setQ(e.target.value),
        onKeyDown: (e) => {
          if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), onClose());
          else if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(list.length - 1, a + 1)));
          else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
          else if (e.key === "Enter" && !e.nativeEvent.isComposing && list[active]) (e.preventDefault(), onPick(list[active]));
        },
      }),
      found === null
        ? h("div", { className: "ai-menu-empty" }, T.typeToSearch)
        : !list.length
          ? h("div", { className: "ai-menu-empty" }, T.noPages)
          : list.map((p, i) =>
              h(
                "button",
                {
                  key: p.id,
                  type: "button",
                  className: `ai-menu-item ${i === active ? "ai-on" : ""}`,
                  onMouseEnter: () => setActive(i),
                  onClick: () => onPick(p),
                },
                h("span", { className: "ai-menu-title" }, `${p.icon && !p.icon.includes("/") ? `${p.icon} ` : "📄 "}${p.title || "—"}`),
                p.path && h("small", null, p.path),
              ),
            ),
    );
  }

  /** The chat of the round button: questions about the page (and pages mentioned), answers to insert in it. */
  function Chat({ ctx }) {
    const [chat, setChat] = React.useState(() => chats.get(ctx.pageId) ?? { id: newId(), pageId: ctx.pageId, pageTitle: ctx.title(), title: "", messages: [] });
    const messages = chat.messages;
    const setMessages = (fn) => setChat((c) => ({ ...c, messages: typeof fn === "function" ? fn(c.messages) : fn }));
    const [draft, setDraft] = React.useState("");
    const [running, setRunning] = React.useState(false);
    const [copied, setCopied] = React.useState(-1);
    const [picking, setPicking] = React.useState(false);
    const [menu, setMenu] = React.useState(null); // "history" | "pages"
    const [refs, setRefs] = React.useState([]);
    // The passage selected in the page when the chat opened, sent with the questions until it is left out.
    const [context, setContext] = React.useState(() => ctx.selection());
    const controller = React.useRef(null);
    const list = React.useRef(null);
    const box = React.useRef(null);

    React.useEffect(() => {
      chats.set(ctx.pageId, chat);
      if (!running) saveChat(chat);
      list.current?.scrollTo({ top: list.current.scrollHeight });
    }, [chat, running]);
    React.useEffect(() => {
      box.current?.focus({ preventScroll: true });
      return () => controller.current?.abort();
    }, []);
    // Opened from "Translate this page" in the page's menu: the languages are offered at once.
    React.useEffect(() => {
      if (ctx.request?.action === "translate") setPicking(true);
    }, [ctx.request?.n]);

    const pageText = () => ctx.text();
    const ask = async (question) => {
      const q = question.trim();
      if (!q || running) return;
      const history = [...messages.filter((m) => !m.error && !m.page), { role: "user", content: q }];
      setDraft("");
      if (box.current) box.current.style.height = "auto";
      await answerInto(q, {}, "/chat", {
        pageId: ctx.pageId,
        title: ctx.title(),
        text: pageText().slice(0, MAX_PAGE),
        content: ctx.content(),
        selection: context,
        refs: refs.map((r) => r.id),
        model: chosenModel(),
        messages: history.map(({ role, content }) => ({ role, content })),
      });
    };
    const translatePage = async (lang) => {
      setPicking(false);
      await answerInto(`${T.s5} · ${lang.label}`, { page: lang.label }, "/translate-page", {
        pageId: ctx.pageId,
        language: lang.name,
        content: ctx.content(),
        model: chosenModel(),
      });
    };
    const answerInto = async (shown, extra, path, body) => {
      if (running) return;
      setChat((c) => ({
        ...c,
        title: c.title || shown.slice(0, 80),
        messages: [...c.messages, { role: "user", content: shown, ...extra }, { role: "assistant", content: "", pending: true, ...extra }],
      }));
      setRunning(true);
      const c = new AbortController();
      controller.current = c;
      const update = (patch) =>
        setMessages((all) => {
          const next = all.slice();
          next[next.length - 1] = { ...next[next.length - 1], ...patch };
          return next;
        });
      try {
        const res = await nootion.fetch(path, { method: "POST", signal: c.signal, body });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let all = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          all += decoder.decode(value, { stream: true });
          const cut = all.indexOf(ERROR_MARK);
          update({ content: cut >= 0 ? all.slice(0, cut) : all });
        }
        const cut = all.indexOf(ERROR_MARK);
        const text = cut >= 0 ? all.slice(0, cut) : all;
        update({ content: text, pending: false, error: cut >= 0 ? all.slice(cut + 1) : text.trim() ? null : T.empty });
      } catch (e) {
        if (c.signal.aborted) update({ pending: false, error: null, stopped: true });
        else update({ pending: false, error: e instanceof Error ? e.message : String(e) });
      } finally {
        if (controller.current === c) controller.current = null;
        setRunning(false);
        void refresh();
      }
    };
    const insert = async (text, how = "insert") => {
      let content = text.trim();
      try {
        const res = await nootion.api("/content", { method: "POST", body: { text: content } });
        if (Array.isArray(res.content) && res.content.length) content = res.content;
      } catch {
        // Plain text then.
      }
      if (how === "replace") ctx.replaceAll(content);
      else ctx.insert(content);
    };
    const copy = async (text, i) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(i);
        setTimeout(() => setCopied(-1), 1500);
      } catch {
        // No clipboard here.
      }
    };
    const fresh = () => {
      controller.current?.abort();
      setChat({ id: newId(), pageId: ctx.pageId, pageTitle: ctx.title(), title: "", messages: [] });
      setPicking(false);
      setRefs([]);
      box.current?.focus();
    };

    const note = !info?.configured
      ? T.notConfigured
      : fill(info.local ? T.chatSentLocal : T.chatSent, { name: info.provider, host: info.host, model: chosenModel() ?? info.model }) +
        (info.limit ? ` ${fill(T.usage, { used: info.used, limit: info.limit })}` : "") +
        (pageText().length > MAX_PAGE ? ` ${fill(T.chatCut, { max: MAX_PAGE.toLocaleString(nootion.locale) })}` : "");

    const suggestions = [
      { icon: "≡", label: T.s1, run: () => ask(T.s1) },
      { icon: "文A", label: T.translateBtn, run: () => setPicking(true) },
      { icon: "◎", label: T.s6, run: () => ask(T.s6) },
      { icon: "☑", label: T.s2, run: () => ask(T.s2) },
      { icon: "✎", label: T.s4, run: () => ask(T.s4) },
    ];

    const header = h(
      "div",
      { className: "ai-chat-head" },
      h(
        "button",
        {
          type: "button",
          className: "ai-chat-title",
          "aria-haspopup": "menu",
          "aria-expanded": menu === "history",
          onClick: () => setMenu(menu === "history" ? null : "history"),
        },
        h("span", { className: "ai-spark", "aria-hidden": true }, "✨"),
        h("span", { className: "ai-chat-name" }, chat.title || T.newChat),
        h("span", { className: "ai-caret", "aria-hidden": true }, "▾"),
      ),
      h("button", { type: "button", className: "ai-icon-btn", title: T.newChat, "aria-label": T.newChat, onClick: fresh }, "✎"),
      h("button", { type: "button", className: "ai-icon-btn", title: T.close, "aria-label": T.close, onClick: () => ctx.close() }, "×"),
      menu === "history" &&
        h(HistoryMenu, {
          current: chat.id,
          onClose: () => setMenu(null),
          onOpen: (c) => {
            controller.current?.abort();
            setChat(c);
            setMenu(null);
          },
        }),
    );

    const empty = h(
      "div",
      { className: "ai-empty" },
      h("div", { className: "ai-avatar", "aria-hidden": true }, "✨"),
      h("div", { className: "ai-greeting" }, T.greeting),
      h(
        "div",
        { className: "ai-suggestions" },
        suggestions.map((s) =>
          h(
            "button",
            { key: s.label, type: "button", className: "ai-suggestion", onClick: s.run, disabled: !info?.configured },
            h("span", { className: "ai-suggestion-icon", "aria-hidden": true }, s.icon),
            s.label,
          ),
        ),
      ),
    );

    return h(
      "div",
      {
        className: "ai-chat",
        "data-assistant-chat": "",
        // Esc closes an open menu first, then (in the panel) the chat.
        onKeyDown: (e) => {
          if (e.key === "Escape" && (menu || picking)) {
            e.stopPropagation();
            setMenu(null);
            setPicking(false);
          }
        },
      },
      header,
      h(
        "div",
        { className: "ai-chat-list", ref: list, "aria-live": "polite" },
        !messages.length && !picking && empty,
        messages.map((m, i) =>
          m.role === "user"
            ? h("div", { key: i, className: "ai-msg-user", "aria-label": T.you }, m.content)
            : h(
                "div",
                { key: i, className: "ai-msg-bot" },
                h("div", { className: "ai-answer" }, preview(h, m.content), m.pending && h("span", { className: "ai-cursor", "aria-hidden": true })),
                m.stopped && h("div", { className: "ai-state" }, T.stopped),
                m.error && h("div", { className: "ai-error", role: "alert" }, m.error),
                !m.pending &&
                  m.content.trim() &&
                  h(
                    "div",
                    { className: "ai-msg-tools" },
                    ctx.canEdit &&
                      m.page &&
                      h("button", { type: "button", className: "ai-btn ai-primary", onClick: () => insert(m.content, "replace") }, T.replacePage),
                    ctx.canEdit && h("button", { type: "button", className: "ai-btn", onClick: () => insert(m.content) }, T.insertPage),
                    h("button", { type: "button", className: "ai-btn", onClick: () => copy(m.content, i) }, copied === i ? T.copied : T.copy),
                  ),
              ),
        ),
        picking &&
          h(
            "div",
            { className: "ai-msg-bot ai-picker" },
            h("div", { className: "ai-hello" }, T.translateInto),
            h(LanguagePicker, { onPick: translatePage, onCancel: () => setPicking(false) }),
          ),
      ),
      h(
        "div",
        { className: "ai-chat-foot" },
        menu === "pages" &&
          h(PageSearch, {
            onClose: () => setMenu(null),
            onPick: (p) => {
              setRefs((all) => (all.some((r) => r.id === p.id) || all.length >= 5 ? all : [...all, p]));
              setMenu(null);
              box.current?.focus();
            },
          }),
        h(
          "form",
          {
            className: "ai-composer",
            onSubmit: (e) => {
              e.preventDefault();
              void ask(draft);
            },
          },
          (context || refs.length > 0) &&
            h(
              "div",
              { className: "ai-chips-row" },
              context &&
                h(
                  "span",
                  { className: "ai-ref", title: context },
                  h("span", { className: "ai-ref-icon", "aria-hidden": true }, "❝"),
                  h("span", { className: "ai-ref-text" }, context),
                  h("button", { type: "button", "aria-label": T.removeContext, title: T.removeContext, onClick: () => setContext("") }, "×"),
                ),
              refs.map((r) =>
                h(
                  "span",
                  { key: r.id, className: "ai-ref", title: r.path ? `${r.path} / ${r.title}` : r.title },
                  h("span", { className: "ai-ref-icon", "aria-hidden": true }, "📄"),
                  h("span", { className: "ai-ref-text" }, r.title || "—"),
                  h("button", { type: "button", "aria-label": T.removeContext, onClick: () => setRefs((all) => all.filter((x) => x.id !== r.id)) }, "×"),
                ),
              ),
            ),
          h("textarea", {
            ref: box,
            rows: 1,
            value: draft,
            placeholder: T.askAi,
            "aria-label": T.chatHint,
            onChange: (e) => {
              setDraft(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            },
            onKeyDown: (e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void ask(draft);
              } else if (e.key === "@" && !draft.trim()) {
                e.preventDefault();
                setMenu("pages");
              }
            },
          }),
          h(
            "div",
            { className: "ai-composer-bar" },
            h(
              "button",
              {
                type: "button",
                className: "ai-icon-btn",
                title: T.mention,
                "aria-label": T.mention,
                onClick: () => setMenu(menu === "pages" ? null : "pages"),
              },
              "@",
            ),
            h(
              "button",
              {
                type: "button",
                className: "ai-icon-btn",
                title: T.translateBtn,
                "aria-label": T.translateBtn,
                disabled: running || !info?.configured,
                onClick: () => setPicking(true),
              },
              "文A",
            ),
            h("span", { style: { flex: 1 } }),
            h(ModelSelect),
            running
              ? h("button", { type: "button", className: "ai-send", title: T.stop, "aria-label": T.stop, onClick: () => controller.current?.abort() }, "■")
              : h(
                  "button",
                  { type: "submit", className: "ai-send", title: T.sendBtn, "aria-label": T.sendBtn, disabled: !draft.trim() || !info?.configured },
                  "↑",
                ),
          ),
        ),
        h("div", { className: "ai-chat-note" }, note),
      ),
    );
  }

  nootion.registerPagePanel({
    label: T.chat,
    icon: "✨",
    visible: () => !!info?.available,
    // The chat draws its own bar: its conversations, a new one, close.
    ownHeader: true,
    // Also in the page's "…" menu.
    menu: [{ label: T.translateBtn, icon: "🌐", action: "translate" }],
    render: (ctx) => h(Chat, { key: ctx.pageId, ctx }),
  });

  const entry = (id, icon) => ({
    id,
    icon,
    label: T[id],
    run: (ctx) => {
      ctx.showPanel((panel) => h(Suggestion, { ctx, panel, action: id }));
    },
  });

  nootion.registerSelectionMenu({
    label: T.menu,
    icon: "✨",
    visible: () => !!info?.available,
    note: destination,
    actions: [entry("summarize", "📝"), entry("translate", "🌐"), entry("improve", "✍️"), entry("continue", "➡️"), entry("ask", "💬")],
  });
}
