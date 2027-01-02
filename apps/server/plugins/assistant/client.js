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
    editMessage: "Edit",
    resend: "Save & ask again",
    cancel: "Cancel",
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
    searchModel: "Search a model…",
    defaultModel: "default",
    recent: "Recent",
    allLanguages: "Languages",
    other: "Into “{q}”",
    model: "Model",
    s5: "Translate this page",
    pageTitle: "Translation of the page",
    replacePage: "Replace the page",
    context: "Selection",
    removeContext: "Leave the selection out",
    addImage: "Add a picture",
    removeImage: "Remove the picture",
    imageAsk: "What does this picture show?",
    imageBad: "This picture can't be read.",
    imageHint: "The model chosen may not read pictures: pick another one, or ask without.",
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
    s7: "Improve the layout of this page",
    s8: "Ask all my notes",
    record: "Record a voice note",
    stopRecording: "Stop and write it out",
    transcribing: "Writing out…",
    saveInbox: "Save to my Inbox (not sent to the AI)",
    savedInbox: "Saved to your Inbox",
    micDenied: "The microphone isn't allowed for this site.",
    editingPage: "Editing the page…",
    pageEdited: "Page edited",
    undoEdit: "Undo",
    redoEdit: "Redo",
    editUndone: "Edit undone",
    makingPages: "Making the new pages…",
    pagesMade: "New pages made.",
    pagesMadeAt: "New pages:",
    pagesUndone: "New pages moved to the trash",
    undoPages: "Undo",
    editOther: "Change to “{title}”", reviewOpen: "Open and review", applyNow: "Apply", otherApplied: "Changed “{title}”", otherUndone: "Change to “{title}” undone", openPage: "Open", readingPages: "Reading the pages it needs…", stepSearch: "Searching the notes…", stepDatabase: "Looking into the database…", stepTasks: "Looking at the to-dos and schedule…", stepWrite: "Making the change…", actMade: "Added “{title}”", actTask: "To-do added: {title}", actUndone: "“{title}” put back as it was", trashAsk: "Delete “{title}”", trashDo: "Move to trash", trashed: "“{title}” moved to the trash", restorePage: "Restore", restored: "“{title}” restored",
    editCut: "The new page was not finished: nothing was changed.",
    notInPage: "This text isn't in the page (any more): it may have been reworded or removed.",
    noChange: "The page needed no change: it is as it was.",
    changesAt: "Changed:",
    removedAt: "removed",
    removedCount: "{count} removed",
    askLabel: "A question before going on", askOther: "Something else…", askReply: "Your answer…", askSend: "Reply", undoConfirm: "Put the page back as it was before this answer? What was written in it since goes too.",
    askAi: "Ask AI anything…",
    commands: "Commands",
    extraHint: "Add details if you like, then send…",
    translateBtn: "Translate this page",
    sendBtn: "Send",
    thisPage: "This page",
    replyIn: "Answer in",
    auto: "The question's language",
    insertTo: "Insert…",
    insertReplace: "In place of the quote",
    insertBelowQuote: "Below the quote",
    insertCursor: "At the cursor",
    insertEnd: "At the end of the page",
    q_summarize: "Summarise the quote",
    q_improve: "Improve the writing of the quote",
    q_continue: "Continue the quote",
    q_translate: "Translate the quote into {lang}",
    source: "From",
    target: "Into",
    detect: "Detect the language",
    detected: "Detected: {lang}",
    translating: "Translating…",
    stopTranslation: "Stop",
    pageSent: "The page is sent to the model to be translated.",
    showOriginal: "Original",
    showTranslation: "Translation",
createSubpage: "Save as subpage",
    go: "Translate",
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
    editMessage: "Modifier",
    resend: "Relancer la question",
    cancel: "Annuler",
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
    searchModel: "Chercher un modèle…",
    defaultModel: "par défaut",
    recent: "Récentes",
    allLanguages: "Langues",
    other: "En « {q} »",
    model: "Modèle",
    s5: "Traduire cette page",
    pageTitle: "Traduction de la page",
    replacePage: "Remplacer la page",
    context: "Sélection",
    removeContext: "Ne pas joindre la sélection",
    addImage: "Ajouter une image",
    removeImage: "Retirer l'image",
    imageAsk: "Que montre cette image ?",
    imageBad: "Cette image est illisible.",
    imageHint: "Le modèle choisi ne lit peut-être pas les images : choisissez-en un autre, ou posez la question sans image.",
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
    s7: "Améliorer la mise en page de cette page",
    s8: "Interroger toutes mes notes",
    record: "Enregistrer une note vocale",
    stopRecording: "Arrêter et l'écrire",
    transcribing: "Transcription…",
    saveInbox: "Enregistrer dans ma Boîte de réception (sans l’envoyer à l’IA)",
    savedInbox: "Enregistré dans votre Boîte de réception",
    micDenied: "Le micro n'est pas autorisé pour ce site.",
    editingPage: "Modification de la page…",
    pageEdited: "Page modifiée",
    undoEdit: "Annuler",
    redoEdit: "Rétablir",
    editUndone: "Modification annulée",
    makingPages: "Création des nouvelles pages…",
    pagesMade: "Nouvelles pages créées.",
    pagesMadeAt: "Nouvelles pages :",
    pagesUndone: "Nouvelles pages mises à la corbeille",
    undoPages: "Annuler",
    editOther: "Modification de « {title} »", reviewOpen: "Ouvrir et relire", applyNow: "Appliquer", otherApplied: "« {title} » modifiée", otherUndone: "Modification de « {title} » annulée", openPage: "Ouvrir", readingPages: "Lecture des pages utiles…", stepSearch: "Recherche dans les notes…", stepDatabase: "Consultation de la base de données…", stepTasks: "Consultation des tâches et de l'agenda…", stepWrite: "Modification en cours…", actMade: "« {title} » ajouté", actTask: "Tâche ajoutée : {title}", actUndone: "« {title} » remis comme avant", trashAsk: "Supprimer « {title} »", trashDo: "Mettre à la corbeille", trashed: "« {title} » mise à la corbeille", restorePage: "Restaurer", restored: "« {title} » restaurée",
    editCut: "La nouvelle page n'a pas été finie : rien n'a été changé.",
    notInPage: "Ce texte n'est pas (plus) dans la page : il a peut-être été reformulé ou supprimé.",
    noChange: "La page n'avait rien à changer : elle est restée telle quelle.",
    changesAt: "Modifié :",
    removedAt: "supprimé",
    removedCount: "{count} supprimé(s)",
    askLabel: "Une question avant de continuer", askOther: "Autre chose…", askReply: "Votre réponse…", askSend: "Répondre", undoConfirm: "Remettre la page comme avant cette réponse ? Ce qui y a été écrit depuis part aussi.",
    askAi: "Demandez ce que vous voulez à l'IA…",
    commands: "Commandes",
    extraHint: "Ajoutez des précisions si vous voulez, puis envoyez…",
    translateBtn: "Traduire cette page",
    sendBtn: "Envoyer",
    thisPage: "Cette page",
    replyIn: "Répondre en",
    auto: "La langue de la question",
    insertTo: "Insérer…",
    insertReplace: "À la place de la citation",
    insertBelowQuote: "Sous la citation",
    insertCursor: "À la position du curseur",
    insertEnd: "À la fin de la page",
    q_summarize: "Résume la citation",
    q_improve: "Améliore l'écriture de la citation",
    q_continue: "Continue la citation",
    q_translate: "Traduis la citation en {lang}",
    source: "De",
    target: "Vers",
    detect: "Détecter la langue",
    detected: "Détectée : {lang}",
    translating: "Traduction…",
    stopTranslation: "Arrêter",
    pageSent: "La page est envoyée au modèle pour être traduite.",
    showOriginal: "Original",
    showTranslation: "Traduction",
createSubpage: "Enregistrer en sous-page",
    go: "Traduire",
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
    editMessage: "Bearbeiten",
    resend: "Speichern & neu fragen",
    cancel: "Abbrechen",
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
    searchModel: "Modell suchen…",
    defaultModel: "Standard",
    recent: "Zuletzt",
    allLanguages: "Sprachen",
    other: "In „{q}“",
    model: "Modell",
    s5: "Diese Seite übersetzen",
    pageTitle: "Übersetzung der Seite",
    replacePage: "Seite ersetzen",
    context: "Auswahl",
    removeContext: "Auswahl nicht mitsenden",
    addImage: "Bild hinzufügen",
    removeImage: "Bild entfernen",
    imageAsk: "Was zeigt dieses Bild?",
    imageBad: "Dieses Bild kann nicht gelesen werden.",
    imageHint: "Das gewählte Modell kann möglicherweise keine Bilder lesen: Wählen Sie ein anderes oder fragen Sie ohne Bild.",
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
    s7: "Das Layout dieser Seite verbessern",
    s8: "Alle meine Notizen fragen",
    record: "Sprachnotiz aufnehmen",
    stopRecording: "Anhalten und aufschreiben",
    transcribing: "Wird aufgeschrieben…",
    saveInbox: "In meinem Eingang speichern (nicht an die KI gesendet)",
    savedInbox: "In Ihrem Eingang gespeichert",
    micDenied: "Das Mikrofon ist für diese Website nicht erlaubt.",
    editingPage: "Seite wird bearbeitet…",
    pageEdited: "Seite bearbeitet",
    undoEdit: "Rückgängig",
    redoEdit: "Wiederholen",
    editUndone: "Änderung rückgängig gemacht",
    makingPages: "Neue Seiten werden erstellt…",
    pagesMade: "Neue Seiten erstellt.",
    pagesMadeAt: "Neue Seiten:",
    pagesUndone: "Neue Seiten in den Papierkorb verschoben",
    undoPages: "Rückgängig",
    editOther: "Änderung an „{title}“", reviewOpen: "Öffnen und prüfen", applyNow: "Übernehmen", otherApplied: "„{title}“ geändert", otherUndone: "Änderung an „{title}“ rückgängig gemacht", openPage: "Öffnen", readingPages: "Liest die nötigen Seiten…", stepSearch: "Notizen werden durchsucht…", stepDatabase: "Datenbank wird gelesen…", stepTasks: "Aufgaben und Termine werden gelesen…", stepWrite: "Änderung wird vorgenommen…", actMade: "„{title}“ hinzugefügt", actTask: "Aufgabe hinzugefügt: {title}", actUndone: "„{title}“ zurückgesetzt", trashAsk: "„{title}“ löschen", trashDo: "In den Papierkorb", trashed: "„{title}“ im Papierkorb", restorePage: "Wiederherstellen", restored: "„{title}“ wiederhergestellt",
    editCut: "Die neue Seite wurde nicht fertig: Es wurde nichts geändert.",
    notInPage: "Dieser Text steht (nicht mehr) auf der Seite: Er wurde vielleicht umformuliert oder entfernt.",
    noChange: "An der Seite war nichts zu ändern: Sie ist unverändert.",
    changesAt: "Geändert:",
    removedAt: "entfernt",
    removedCount: "{count} entfernt",
    askLabel: "Eine Frage, bevor es weitergeht", askOther: "Etwas anderes…", askReply: "Ihre Antwort…", askSend: "Antworten", undoConfirm: "Die Seite wie vor dieser Antwort wiederherstellen? Was seitdem geschrieben wurde, geht auch verloren.",
    askAi: "Frag die KI…",
    commands: "Befehle",
    extraHint: "Füge bei Bedarf Details hinzu und sende…",
    translateBtn: "Diese Seite übersetzen",
    sendBtn: "Senden",
    thisPage: "Diese Seite",
    replyIn: "Antworten auf",
    auto: "Sprache der Frage",
    insertTo: "Einfügen…",
    insertReplace: "Anstelle des Zitats",
    insertBelowQuote: "Unter dem Zitat",
    insertCursor: "An der Cursorposition",
    insertEnd: "Am Ende der Seite",
    q_summarize: "Fasse das Zitat zusammen",
    q_improve: "Verbessere den Text des Zitats",
    q_continue: "Setze das Zitat fort",
    q_translate: "Übersetze das Zitat in {lang}",
    source: "Von",
    target: "Nach",
    detect: "Sprache erkennen",
    detected: "Erkannt: {lang}",
    translating: "Übersetzt…",
    stopTranslation: "Stoppen",
    pageSent: "Die Seite wird zum Übersetzen an das Modell gesendet.",
    showOriginal: "Original",
    showTranslation: "Übersetzung",
createSubpage: "Als Unterseite speichern",
    go: "Übersetzen",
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
    editMessage: "Editar",
    resend: "Guardar y volver a preguntar",
    cancel: "Cancelar",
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
    searchModel: "Buscar un modelo…",
    defaultModel: "predeterminado",
    recent: "Recientes",
    allLanguages: "Idiomas",
    other: "Al «{q}»",
    model: "Modelo",
    s5: "Traducir esta página",
    pageTitle: "Traducción de la página",
    replacePage: "Reemplazar la página",
    context: "Selección",
    removeContext: "No incluir la selección",
    addImage: "Añadir una imagen",
    removeImage: "Quitar la imagen",
    imageAsk: "¿Qué muestra esta imagen?",
    imageBad: "No se puede leer esta imagen.",
    imageHint: "Puede que el modelo elegido no lea imágenes: elija otro o pregunte sin imagen.",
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
    s7: "Mejorar el diseño de esta página",
    s8: "Preguntar a todas mis notas",
    record: "Grabar una nota de voz",
    stopRecording: "Detener y escribirla",
    transcribing: "Transcribiendo…",
    saveInbox: "Guardar en mi Bandeja de entrada (sin enviarlo a la IA)",
    savedInbox: "Guardado en tu Bandeja de entrada",
    micDenied: "El micrófono no está permitido para este sitio.",
    editingPage: "Editando la página…",
    pageEdited: "Página editada",
    undoEdit: "Deshacer",
    redoEdit: "Rehacer",
    editUndone: "Cambio deshecho",
    makingPages: "Creando las páginas nuevas…",
    pagesMade: "Páginas nuevas creadas.",
    pagesMadeAt: "Páginas nuevas:",
    pagesUndone: "Páginas nuevas movidas a la papelera",
    undoPages: "Deshacer",
    editOther: "Cambio en «{title}»", reviewOpen: "Abrir y revisar", applyNow: "Aplicar", otherApplied: "«{title}» cambiada", otherUndone: "Cambio en «{title}» deshecho", openPage: "Abrir", readingPages: "Leyendo las páginas necesarias…", stepSearch: "Buscando en las notas…", stepDatabase: "Consultando la base de datos…", stepTasks: "Consultando las tareas y la agenda…", stepWrite: "Haciendo el cambio…", actMade: "«{title}» añadido", actTask: "Tarea añadida: {title}", actUndone: "«{title}» como estaba antes", trashAsk: "Eliminar «{title}»", trashDo: "Mover a la papelera", trashed: "«{title}» movida a la papelera", restorePage: "Restaurar", restored: "«{title}» restaurada",
    editCut: "La nueva página no se terminó: no se cambió nada.",
    notInPage: "Este texto no está (ya) en la página: puede haberse reformulado o quitado.",
    noChange: "La página no necesitaba cambios: sigue igual.",
    changesAt: "Cambiado:",
    removedAt: "eliminado",
    removedCount: "{count} eliminado(s)",
    askLabel: "Una pregunta antes de seguir", askOther: "Otra cosa…", askReply: "Tu respuesta…", askSend: "Responder", undoConfirm: "¿Devolver la página a como estaba antes de esta respuesta? Lo escrito desde entonces también se pierde.",
    askAi: "Pregunta lo que quieras a la IA…",
    commands: "Comandos",
    extraHint: "Añade detalles si quieres y envía…",
    translateBtn: "Traducir esta página",
    sendBtn: "Enviar",
    thisPage: "Esta página",
    replyIn: "Responder en",
    auto: "El idioma de la pregunta",
    insertTo: "Insertar…",
    insertReplace: "En lugar de la cita",
    insertBelowQuote: "Debajo de la cita",
    insertCursor: "En la posición del cursor",
    insertEnd: "Al final de la página",
    q_summarize: "Resume la cita",
    q_improve: "Mejora la redacción de la cita",
    q_continue: "Continúa la cita",
    q_translate: "Traduce la cita al {lang}",
    source: "De",
    target: "A",
    detect: "Detectar el idioma",
    detected: "Detectado: {lang}",
    translating: "Traduciendo…",
    stopTranslation: "Detener",
    pageSent: "La página se envía al modelo para traducirla.",
    showOriginal: "Original",
    showTranslation: "Traducción",
createSubpage: "Guardar como subpágina",
    go: "Traducir",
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
    editMessage: "Modifica",
    resend: "Salva e chiedi di nuovo",
    cancel: "Annulla",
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
    searchModel: "Cerca un modello…",
    defaultModel: "predefinito",
    recent: "Recenti",
    allLanguages: "Lingue",
    other: "In «{q}»",
    model: "Modello",
    s5: "Traduci questa pagina",
    pageTitle: "Traduzione della pagina",
    replacePage: "Sostituisci la pagina",
    context: "Selezione",
    removeContext: "Non includere la selezione",
    addImage: "Aggiungi un'immagine",
    removeImage: "Rimuovi l'immagine",
    imageAsk: "Che cosa mostra questa immagine?",
    imageBad: "Impossibile leggere questa immagine.",
    imageHint: "Il modello scelto potrebbe non leggere le immagini: scegline un altro o chiedi senza immagine.",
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
    s7: "Migliorare l'impaginazione di questa pagina",
    s8: "Chiedi a tutte le mie note",
    record: "Registra una nota vocale",
    stopRecording: "Ferma e trascrivi",
    transcribing: "Trascrizione…",
    saveInbox: "Salva nella mia Posta in arrivo (senza inviarlo all’IA)",
    savedInbox: "Salvato nella tua Posta in arrivo",
    micDenied: "Il microfono non è consentito per questo sito.",
    editingPage: "Modifica della pagina…",
    pageEdited: "Pagina modificata",
    undoEdit: "Annulla",
    redoEdit: "Ripeti",
    editUndone: "Modifica annullata",
    makingPages: "Creazione delle nuove pagine…",
    pagesMade: "Nuove pagine create.",
    pagesMadeAt: "Nuove pagine:",
    pagesUndone: "Nuove pagine spostate nel cestino",
    undoPages: "Annulla",
    editOther: "Modifica a «{title}»", reviewOpen: "Apri e rivedi", applyNow: "Applica", otherApplied: "«{title}» modificata", otherUndone: "Modifica a «{title}» annullata", openPage: "Apri", readingPages: "Lettura delle pagine necessarie…", stepSearch: "Ricerca nelle note…", stepDatabase: "Consultazione del database…", stepTasks: "Consultazione di attività e agenda…", stepWrite: "Modifica in corso…", actMade: "«{title}» aggiunto", actTask: "Attività aggiunta: {title}", actUndone: "«{title}» riportato com'era", trashAsk: "Eliminare «{title}»", trashDo: "Sposta nel cestino", trashed: "«{title}» spostata nel cestino", restorePage: "Ripristina", restored: "«{title}» ripristinata",
    editCut: "La nuova pagina non è stata finita: non è stato cambiato nulla.",
    notInPage: "Questo testo non è (più) nella pagina: potrebbe essere stato riformulato o rimosso.",
    noChange: "La pagina non aveva nulla da cambiare: è rimasta com'era.",
    changesAt: "Modificato:",
    removedAt: "rimosso",
    removedCount: "{count} rimosso/i",
    askLabel: "Una domanda prima di continuare", askOther: "Altro…", askReply: "La tua risposta…", askSend: "Rispondi", undoConfirm: "Riportare la pagina com’era prima di questa risposta? Anche ciò che è stato scritto dopo andrà perso.",
    askAi: "Chiedi qualsiasi cosa all'IA…",
    commands: "Comandi",
    extraHint: "Aggiungi dettagli se vuoi, poi invia…",
    translateBtn: "Traduci questa pagina",
    sendBtn: "Invia",
    thisPage: "Questa pagina",
    replyIn: "Rispondi in",
    auto: "La lingua della domanda",
    insertTo: "Inserisci…",
    insertReplace: "Al posto della citazione",
    insertBelowQuote: "Sotto la citazione",
    insertCursor: "Alla posizione del cursore",
    insertEnd: "Alla fine della pagina",
    q_summarize: "Riassumi la citazione",
    q_improve: "Migliora la scrittura della citazione",
    q_continue: "Continua la citazione",
    q_translate: "Traduci la citazione in {lang}",
    source: "Da",
    target: "In",
    detect: "Rileva la lingua",
    detected: "Rilevata: {lang}",
    translating: "Traduzione…",
    stopTranslation: "Interrompi",
    pageSent: "La pagina viene inviata al modello per essere tradotta.",
    showOriginal: "Originale",
    showTranslation: "Traduzione",
createSubpage: "Salva come sottopagina",
    go: "Traduci",
  },
  zh: {
    menu: "AI",
    summarize: "总结",
    translate: "翻译为…",
    improve: "润色文字",
    continue: "续写",
    ask: "提问…",
    titles: { summarize: "总结", translate: "翻译", improve: "润色后的文字", continue: "续写", ask: "回答" },
    sentTo: "选中的文字会发送给 {name}（{model}）。",
    sentToLocal: "选中的文字会发送给 {host} 上的模型（{model}）。",
    notConfigured: "尚未设置：需要管理员在 管理 › 插件 中填入密钥。",
    usage: "今天已使用 {used} / {limit} 次请求。",
    language: "语言",
    languageHint: "English、Deutsch、日本語…",
    question: "你关于选中内容的问题",
    questionHint: "提到了哪些日期？语气是否太正式？…",
    send: "发送",
    sendTranslate: "翻译",
    writing: "正在写…",
    stop: "停止",
    replace: "替换",
    insertBelow: "插入到下方",
    insert: "插入",
    retry: "重试",
    editMessage: "编辑",
    resend: "保存并重问",
    cancel: "取消",
    discard: "放弃",
    close: "关闭",
    stopped: "已停止。",
    empty: "模型没有给出回答。",
    escape: "Esc 关闭",
    chat: "AI 助手",
    chatHello: "关于这个页面随便问：总结、还剩什么要做、要添加的草稿…",
    chatHint: "就这个页面提问…",
    chatSent: "每次提问时，这个页面会发送给 {name}（{model}）。",
    chatSentLocal: "每次提问时，这个页面会发送给 {host} 上的模型（{model}）。",
    chatCut: "只发送页面的开头部分（{max} 个字符）。",
    insertPage: "插入到页面",
    copy: "复制",
    copied: "已复制",
    newChat: "新对话",
    you: "你",
    s1: "总结这个页面",
    s2: "还剩什么要做？",
    s3: "为这个页面建议一个计划",
    s4: "写一段结论",
    searchLanguage: "搜索语言…",
    searchModel: "搜索模型…",
    defaultModel: "默认",
    recent: "最近",
    allLanguages: "语言",
    other: "翻译为“{q}”",
    model: "模型",
    s5: "翻译这个页面",
    pageTitle: "页面翻译",
    replacePage: "替换页面",
    context: "选中内容",
    removeContext: "不包含选中内容",
    addImage: "添加图片",
    removeImage: "移除图片",
    imageAsk: "这张图片里是什么？",
    imageBad: "无法读取这张图片。",
    imageHint: "所选模型可能不支持图片：请换一个模型，或不带图片提问。",
    translateInto: "把这个页面翻译为…",
    greeting: "今天有什么可以帮你？",
    history: "对话记录",
    noHistory: "还没有之前的对话。",
    deleteChat: "删除这个对话",
    mention: "提及页面",
    searchPages: "搜索页面…",
    noPages: "没有找到页面。",
    typeToSearch: "输入页面名称。",
    s6: "深入分析这个页面",
    s7: "改进这个页面的排版",
    s8: "问我所有的笔记",
    record: "录制语音笔记",
    stopRecording: "停止并转成文字",
    transcribing: "正在转文字…",
    saveInbox: "把输入内容存到收件箱（不发给 AI）",
    savedInbox: "已保存到你的收件箱",
    micDenied: "此网站不允许使用麦克风。",
    editingPage: "正在编辑页面…",
    pageEdited: "页面已编辑",
    undoEdit: "撤销",
    redoEdit: "重做",
    editUndone: "已撤销编辑",
    makingPages: "正在新建页面…",
    pagesMade: "已新建页面。",
    pagesMadeAt: "已新建：",
    pagesUndone: "新页面已移到回收站",
    undoPages: "撤销",
    editOther: "修改「{title}」", reviewOpen: "打开并审阅", applyNow: "直接应用", otherApplied: "已修改「{title}」", otherUndone: "已撤销对「{title}」的修改", openPage: "打开", readingPages: "正在读取需要的页面…", stepSearch: "正在搜索笔记…", stepDatabase: "正在查看数据库…", stepTasks: "正在查看待办和日程…", stepWrite: "正在修改…", actMade: "已添加「{title}」", actTask: "已添加待办：{title}", actUndone: "已恢复「{title}」原来的内容", trashAsk: "删除「{title}」", trashDo: "移到废纸篓", trashed: "已将「{title}」移到废纸篓", restorePage: "恢复", restored: "已恢复「{title}」",
    editCut: "新页面没有写完：没有做任何更改。",
    notInPage: "页面里找不到这段文字：可能已被改写或删除。",
    noChange: "这次没有修改页面，页面保持原样。",
    changesAt: "已更改：",
    removedAt: "已删除",
    removedCount: "删除了 {count} 处",
    askLabel: "继续之前想确认一下", askOther: "其他…", askReply: "你的回答…", askSend: "回复", undoConfirm: "把页面恢复到这次回答之前的样子？之后在该页面写的内容也会一起撤掉。",
    askAi: "问 AI 任何问题…",
    commands: "命令",
    extraHint: "可以补充细节，然后发送…",
    translateBtn: "翻译这个页面",
    sendBtn: "发送",
    thisPage: "这个页面",
    replyIn: "回答语言",
    auto: "提问所用的语言",
    insertTo: "插入…",
    insertReplace: "替换引用内容",
    insertBelowQuote: "引用内容下方",
    insertCursor: "光标处",
    insertEnd: "页面末尾",
    q_summarize: "总结引用内容",
    q_improve: "润色引用内容",
    q_continue: "续写引用内容",
    q_translate: "把引用内容翻译为{lang}",
    source: "源语言",
    target: "目标语言",
    detect: "自动检测语言",
    detected: "检测到：{lang}",
    translating: "正在翻译…",
    stopTranslation: "停止",
    pageSent: "页面会发送给模型进行翻译。",
    showOriginal: "原文",
    showTranslation: "译文",
    createSubpage: "另存为子页面",
    go: "翻译",
  },
};

/** Languages offered for a translation (any other may be typed). */
/** What "Summarise this page" asks: a summary much shorter than the page, not a retelling of it. */
const SUMMARY_QUOTE = "Summarise the quote in at most 50 words: one or two sentences, or up to 3 short bullets. No intro.";
const SUMMARY =
  "Summarise this page in at most 80 words: one sentence with its gist, then at most 4 short bullets with what matters " +
  "most (decisions, figures, dates, what is left to do). No heading, no intro, no section-by-section retelling, no detail " +
  "a reader could skip.";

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
/** What the server tells beside the answer's text, as JSON between these: { clear }, { step, write } or { act }. */
const EVENTS = /\u0002([^\u0003]*)(?:\u0003|$)/g;
/** Longest page sent with a question (characters), as the server allows. */
const MAX_PAGE = 30000;
/** Conversations, per page, while the app is open. */
const LAST_LANGUAGES = "nootion-assistant-languages";
const REPLY_LANGUAGE = "nootion-assistant-reply-language";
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
.ai-answer .ai-code { background: rgba(128,128,128,.12); border-radius: 6px; padding: 8px 10px; overflow-x: auto; font-size: 13px; margin: 0 0 6px; white-space: pre; }
.ai-rich .nootion-content { font-size: 14px; line-height: 1.6; }
.ai-rich .nootion-content > :first-child { margin-top: 0; }
.ai-answer .ai-math { font-family: KaTeX_Main, "Times New Roman", serif; font-style: italic; }
.ai-langs { border: 1px solid rgba(128,128,128,.3); border-radius: 8px; width: 100%; max-width: 360px; overflow: hidden; }
.ai-langs .ai-input { border: 0; border-bottom: 1px solid rgba(128,128,128,.25); border-radius: 0; width: 100%; padding: 7px 10px; }
.ai-langs .ai-input:focus { outline: none; }
.ai-lang-list { max-height: 240px; overflow-y: auto; padding: 4px; }
.ai-lang-sec { font-size: 11px; color: #737373; padding: 6px 8px 2px; }
.ai-lang { display: flex; width: 100%; gap: 8px; align-items: baseline; text-align: left; border: 0; background: transparent; color: inherit; font: inherit; font-size: 14px; padding: 5px 8px; border-radius: 6px; cursor: pointer; }
.ai-lang small { color: #8a8a8a; font-size: 12px; }
.ai-lang[aria-selected="true"], .ai-lang:hover { background: rgba(124,58,237,.1); }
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
.ai-icon-btn.ai-recording { color: #e03e3e; animation: ai-pulse 1.2s ease-in-out infinite; }
@keyframes ai-pulse { 50% { opacity: .45; } }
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
.ai-suggestion-icon { width: 20px; display: inline-flex; align-items: center; justify-content: center; color: #525252; flex: none; }
.dark .ai-suggestion-icon { color: #c4c4c4; }
.ai-spark { display: inline-flex; }
.ai-msg-user { align-self: flex-end; max-width: 85%; background: rgba(128,128,128,.12); border-radius: 12px; padding: 6px 11px; white-space: pre-wrap; word-break: break-word; }
.ai-msg-edit { display: none; vertical-align: -2px; margin-left: 6px; border: 0; background: transparent; color: #737373; cursor: pointer; padding: 1px; border-radius: 4px; }
.ai-msg-user:hover .ai-msg-edit, .ai-msg-edit:focus-visible { display: inline-flex; }
@media (hover: none) { .ai-msg-user .ai-msg-edit { display: inline-flex; } }
.ai-msg-edit:hover { color: #2383e2; }
.ai-msg-edit-box { display: flex; flex-direction: column; gap: 6px; min-width: min(320px, 62vw); }
.ai-msg-edit-box textarea { min-width: 0; white-space: pre-wrap; }
.ai-msg-edit-actions { display: flex; justify-content: flex-end; gap: 6px; }
.ai-retry-box { align-items: center; }
.ai-pics { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
.ai-pic { position: relative; display: inline-flex; }
.ai-pic img { display: block; height: 56px; max-width: 120px; object-fit: cover; border-radius: 6px; border: 1px solid rgba(128,128,128,.3); }
.ai-msg-user .ai-pic img { height: auto; max-height: 180px; max-width: 100%; object-fit: contain; }
.ai-pic button { position: absolute; top: -6px; right: -6px; width: 18px; height: 18px; border: 0; border-radius: 50%; background: #444; color: #fff; font-size: 12px; line-height: 1; cursor: pointer; padding: 0; }
.ai-msg-bot { align-self: stretch; max-width: 100%; }
.ai-msg-quote { display: block; width: 100%; text-align: left; font: inherit; font-size: 12px; color: #737373; background: transparent; border: 0; border-left: 2px solid rgba(128,128,128,.4); padding: 0 0 0 6px; margin-bottom: 4px; max-height: 3.6em; overflow: hidden; cursor: pointer; }
.ai-msg-quote:hover, .ai-msg-page:hover { color: #2383e2; }
.ai-msg-page { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border: 0; background: transparent; color: #737373; font: inherit; font-size: 11px; padding: 0; margin-bottom: 2px; cursor: pointer; text-align: left; }
.ai-insert { position: relative; }
.ai-insert-menu { bottom: calc(100% + 4px); left: 0; min-width: 200px; }
.ai-tr-card { border: 1px solid rgba(128,128,128,.25); border-radius: 12px; box-shadow: 0 8px 28px rgba(0,0,0,.08); padding: 12px; max-width: 380px; display: flex; flex-direction: column; gap: 8px; font-size: 14px; }
.ai-tr-title { font-weight: 600; }
.ai-tr-row { display: flex; align-items: center; gap: 8px; font-size: 12px; color: #737373; }
.ai-tr-row select { color: inherit; font-size: 13px; }
.ai-tr-float { position: fixed; z-index: 45; top: 48px; right: calc(var(--nt-page-panel, 0px) + 16px); width: 340px; max-width: calc(100vw - 32px); background: #fff; }
.dark .ai-tr-float { background: #1f1f1f; }
.ai-tr-bar { position: fixed; z-index: 35; top: 56px; right: calc(var(--nt-page-panel, 0px) + 16px); display: inline-flex; align-items: center; gap: 2px; max-width: calc(100vw - 32px); flex-wrap: wrap; white-space: nowrap; border: 1px solid rgba(128,128,128,.25); border-radius: 10px; background: rgba(255,255,255,.96); backdrop-filter: blur(6px); box-shadow: 0 4px 16px rgba(0,0,0,.10); padding: 3px 4px 3px 10px; font-size: 13px; overflow: hidden; }
.ai-tr-short { display: none; }
@media (max-width: 767px) {
  .ai-tr-bar { top: calc(54px + env(safe-area-inset-top)); left: 8px; right: 8px; max-width: none; flex-wrap: nowrap; justify-content: space-between; padding-left: 6px; }
  .ai-tr-bar > [aria-hidden="true"]:first-child, .ai-tr-long { display: none; }
  .ai-tr-short { display: inline; }
  .ai-tr-state { font-size: 0; padding: 0 4px; }
  .ai-tr-state .ai-spinner { margin-right: 0; }
  .ai-tr-bar .ai-tr-select { min-width: 0; flex: 0 1 auto; }
}
.ai-tr-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; overflow: hidden; }
.ai-tr-progress > span { display: block; height: 100%; background: #2383e2; transition: width .4s ease; }
@keyframes ai-slide { 0% { transform: translateX(-100%); } 100% { transform: translateX(340%); } }
@keyframes ai-spin { to { transform: rotate(360deg); } }
.ai-spinner { display: inline-block; width: 12px; height: 12px; border: 2px solid rgba(128,128,128,.3); border-top-color: #2383e2; border-radius: 50%; animation: ai-spin .8s linear infinite; vertical-align: -2px; margin-right: 6px; }
.ai-tr-state { padding: 0 6px; }
@keyframes ai-shimmer { 0% { background-position: 100% 0; } 100% { background-position: -100% 0; } }
.ai-skeleton { display: flex; flex-direction: column; gap: 14px; padding: 8px 0 24px; }
.ai-skeleton > span { display: block; height: 14px; border-radius: 6px; background: linear-gradient(90deg, rgba(128,128,128,.12) 25%, rgba(128,128,128,.24) 50%, rgba(128,128,128,.12) 75%); background-size: 200% 100%; animation: ai-shimmer 1.4s ease-in-out infinite; }
@keyframes ai-bounce { 0%, 80%, 100% { transform: translateY(0); opacity: .35; } 40% { transform: translateY(-4px); opacity: 1; } }
.ai-dots { display: inline-flex; gap: 4px; padding: 8px 2px; }
.ai-dots > span { width: 7px; height: 7px; border-radius: 50%; background: #8b5cf6; animation: ai-bounce 1.2s ease-in-out infinite; }
.ai-dots > span:nth-child(2) { animation-delay: .15s; }
.ai-dots > span:nth-child(3) { animation-delay: .3s; }
@media (prefers-reduced-motion: reduce) { .ai-dots > span, .ai-spinner, .ai-skeleton > span, .ai-tr-progress > span { animation: none !important; } }
.dark .ai-tr-bar { background: rgba(31,31,31,.96); }
.ai-tr-bar > * { flex: none; }
.ai-tr-bar .ai-tr-select { border-color: transparent; field-sizing: content; }
.ai-tr-bar .ai-tr-select:hover { border-color: rgba(128,128,128,.3); }
.ai-tr-arrow { color: #8a8a8a; padding: 0 2px; }
.ai-tr-sep { width: 1px; align-self: stretch; margin: 3px 4px; background: rgba(128,128,128,.25); }
.ai-tr-select { border: 1px solid rgba(128,128,128,.3); border-radius: 6px; background: transparent; color: inherit; font: inherit; font-size: 13px; padding: 3px 6px; cursor: pointer; min-width: 0; max-width: 200px; }
.ai-tr-select option { color: initial; }
.ai-tr-grid { display: grid; grid-template-columns: auto 1fr; align-items: center; gap: 8px 10px; font-size: 13px; color: #737373; }
.ai-tr-grid .ai-tr-select { max-width: none; width: 100%; color: #1f1f1f; }
.dark .ai-tr-grid .ai-tr-select { color: #e5e5e5; }
.ai-tr-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 4px; }
.ai-tr-go { border: 0; border-radius: 6px; background: #2383e2; color: #fff; font: inherit; font-size: 13px; padding: 5px 12px; cursor: pointer; }
.ai-tr-go:disabled { opacity: .5; cursor: default; }
.ai-tr-link { border: 0; background: transparent; color: #2383e2; font: inherit; font-size: 13px; padding: 4px 8px; border-radius: 6px; cursor: pointer; white-space: nowrap; }
.ai-tr-link:hover { background: rgba(128,128,128,.12); }
.ai-tr-link:disabled { opacity: .5; cursor: default; }
.ai-tr-text { max-height: none; overflow: visible; }
.ai-msg-bot .ai-answer { font-size: 14px; max-height: none; overflow: visible; }
.ai-msg-bot .ai-state { color: #737373; font-size: 12px; }
.ai-msg-tools { display: flex; gap: 4px; margin-top: 4px; flex-wrap: wrap; }
.ai-composer { position: relative; }
.ai-slash { left: 0; right: 0; bottom: calc(100% + 6px); }
.ai-slash .ai-suggestion { width: 100%; margin: 0; padding: 6px 8px; }
.ai-slash .ai-suggestion[aria-selected="true"] { background: rgba(128,128,128,.12); }
.ai-slash-key { color: #8a8a8a; font-size: 12px; }
.ai-ref-cmd { background: rgba(35,131,226,.1); }
/* The lists open above the whole composer (its width), not the chip: the chip may be at the panel's edge. */
.ai-chip-wrap { min-width: 0; display: inline-flex; }
.ai-chip { display: inline-flex; align-items: center; gap: 3px; min-width: 0; max-width: 150px; border: 0; background: transparent; color: #6b6b6b; font: inherit; font-size: 12px; padding: 3px 7px; border-radius: 999px; cursor: pointer; }
.ai-chip:hover, .ai-chip[aria-expanded="true"] { background: rgba(128,128,128,.12); color: inherit; }
.ai-chip-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-chip-caret { font-size: 9px; opacity: .7; }
.ai-chip-menu { bottom: calc(100% + 6px); left: 0; right: 0; display: flex; flex-direction: column; max-height: 320px; overflow: hidden; }
.ai-chip-search { margin: 2px 2px 4px; font-size: 13px; }
.ai-chip-list { overflow-y: auto; outline: none; }
.ai-chip-item { display: flex; flex-direction: row; align-items: center; gap: 6px; width: 100%; text-align: left; }
.ai-chip-item[data-active] { background: rgba(128,128,128,.12); }
.ai-chip-item small { margin-left: auto; color: #8a8a8a; font-size: 11px; white-space: nowrap; }
.ai-chip-check { width: 12px; flex: none; color: #2383e2; font-size: 12px; }
.ai-chip-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-act { margin-top: 8px; border: 1px solid rgba(128,128,128,.2); border-radius: 10px; padding: 8px 10px; background: rgba(128,128,128,.04); display: flex; flex-direction: column; gap: 6px; }
.ai-act-head { display: flex; align-items: center; gap: 8px; min-height: 24px; font-size: 13px; }
.ai-act-icon { flex: none; width: 22px; height: 22px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: rgba(34,197,94,.14); color: #16a34a; }
.ai-act-icon svg { width: 13px; height: 13px; }
.ai-act[data-tone="ask"] .ai-act-icon { background: rgba(35,131,226,.14); color: #2383e2; }
.ai-act[data-tone="danger"] .ai-act-icon { background: rgba(235,87,87,.14); color: #e03e3e; }
.ai-act[data-tone="off"] .ai-act-icon { background: rgba(128,128,128,.14); color: #8a8a8a; }
.ai-act[data-tone="off"] .ai-act-title { color: #8a8a8a; }
.ai-act-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; }
.ai-act-actions { display: flex; align-items: center; gap: 2px; flex: none; }
.ai-act-actions .ai-btn { font-size: 12px; padding: 3px 8px; }
.ai-act-actions .ai-btn.ai-primary { background: #2383e2; border-color: #2383e2; color: #fff; opacity: 1; }
.ai-act-actions .ai-btn.ai-primary:hover { background: #1a6fc4; }
.ai-act-actions .ai-btn.ai-danger { color: #e03e3e; opacity: 1; }
.ai-act-actions .ai-btn.ai-danger:hover { background: rgba(235,87,87,.12); }
.ai-act-body { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding-left: 30px; }
.ai-act-note { color: #8a8a8a; font-size: 12px; }
.ai-change-link { display: inline-flex; align-items: center; gap: 4px; border: 0; background: rgba(128,128,128,.1); color: inherit; font: inherit; font-size: 12px; padding: 2px 8px; border-radius: 6px; cursor: pointer; max-width: 100%; min-width: 0; }
.ai-change-link svg { flex: none; width: 12px; height: 12px; opacity: .6; }
.ai-change-text { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-change-link:hover { background: rgba(128,128,128,.18); }
.ai-change-num { color: #8a8a8a; font-variant-numeric: tabular-nums; }
.ai-ask { margin-top: 6px; border: 1px solid rgba(35,131,226,.35); border-radius: 12px; padding: 10px 12px 12px; background: rgba(35,131,226,.05); display: flex; flex-direction: column; gap: 8px; }
.ai-ask[data-answered] { border-color: rgba(128,128,128,.22); background: rgba(128,128,128,.04); }
.ai-ask-head { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #2383e2; font-weight: 500; }
.ai-ask[data-answered] .ai-ask-head { color: #8a8a8a; }
.ai-ask-icon { width: 18px; height: 18px; border-radius: 999px; display: inline-flex; align-items: center; justify-content: center; background: currentColor; font-size: 11px; font-weight: 700; }
.ai-ask-icon { color: #fff; background: #2383e2; }
.ai-ask[data-answered] .ai-ask-icon { background: #a3a3a3; }
.ai-ask-question { font-size: 14px; line-height: 1.5; white-space: pre-wrap; }
.ai-ask-choices { display: flex; flex-direction: column; gap: 4px; }
.ai-ask-choice { display: flex; align-items: center; gap: 8px; width: 100%; text-align: left; border: 1px solid rgba(128,128,128,.25); border-radius: 8px; background: transparent; color: inherit; font: inherit; font-size: 13px; padding: 6px 10px; cursor: pointer; transition: background .12s, border-color .12s; }
.ai-ask-choice:hover:not(:disabled) { border-color: #2383e2; background: rgba(35,131,226,.08); }
.ai-ask-choice:disabled { cursor: default; opacity: .55; }
.ai-ask-choice[aria-pressed="true"] { opacity: 1; border-color: #2383e2; background: rgba(35,131,226,.1); }
.ai-ask-key { flex: none; width: 18px; height: 18px; border-radius: 5px; display: inline-flex; align-items: center; justify-content: center; font-size: 11px; color: #8a8a8a; border: 1px solid rgba(128,128,128,.3); }
.ai-ask-choice[aria-pressed="true"] .ai-ask-key { color: #fff; background: #2383e2; border-color: #2383e2; }
.ai-ask-other { display: flex; gap: 6px; }
.ai-ask-other .ai-input { flex: 1; min-width: 0; }
.ai-ask-other .ai-btn.ai-primary { background: #2383e2; border-color: #2383e2; color: #fff; }
.ai-ask-other .ai-btn.ai-primary:disabled { opacity: .45; }
.ai-ask-given { font-size: 13px; color: #737373; }
.ai-rich a[href*="/__find#"] { color: #2383e2; text-decoration: underline dotted; cursor: pointer; }
.ai-find-missing { position: fixed; z-index: 60; max-width: 250px; padding: 6px 10px; border-radius: 8px; font-size: 12px; line-height: 1.4; background: #262626; color: #fff; box-shadow: 0 4px 12px rgba(0,0,0,.2); pointer-events: none; }
.ai-msg-tools .ai-btn { font-size: 12px; padding: 2px 8px; }
.ai-btn.ai-tool { display: inline-flex; align-items: center; gap: 5px; border-color: transparent; background: transparent; color: inherit; opacity: .65; padding: 3px 7px; }
.ai-btn.ai-tool:hover, .ai-btn.ai-tool[aria-expanded="true"] { opacity: 1; background: rgba(128,128,128,.14); }
.ai-btn.ai-tool svg { flex-shrink: 0; }
.ai-hello { color: #737373; margin-bottom: 6px; }
.ai-chat-foot { position: relative; padding: 6px 12px 10px; }
.ai-composer { border: 1px solid rgba(128,128,128,.22); border-radius: 16px; padding: 10px 10px 8px 14px; box-shadow: 0 6px 20px rgba(0,0,0,.06), 0 1px 3px rgba(0,0,0,.04); background: inherit; }
.ai-composer:focus-within { border-color: rgba(128,128,128,.55); }
.ai-composer textarea { width: 100%; border: 0; outline: none; resize: none; background: transparent; color: inherit; font: inherit; max-height: 160px; min-height: 22px; padding: 2px 0; }
.ai-chips-row { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 6px; }
.ai-ref { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; border: 1px solid rgba(128,128,128,.3); border-radius: 6px; padding: 1px 4px 1px 6px; font-size: 12px; color: #555; }
.dark .ai-ref { color: #c4c4c4; }
.ai-ref-text { min-width: 0; max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ai-ref button { border: 0; background: transparent; color: inherit; cursor: pointer; font-size: 13px; line-height: 1; padding: 0 2px; }
.ai-composer-bar { display: flex; align-items: center; gap: 2px; margin-top: 4px; }
.ai-composer-bar .ai-icon-btn { font-size: 13px; }
.ai-send { flex: none; width: 28px; height: 28px; padding: 0; border-radius: 50%; border: 0; background: #2383e2; color: #fff; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; margin-left: 4px; }
.ai-stop { width: 10px; height: 10px; border-radius: 2px; background: currentColor; }
.ai-send:disabled { background: #cfcfcd; cursor: default; }
.dark .ai-send:disabled { background: #4a4a4a; color: #a3a3a3; }
.ai-chat-note { margin-top: 6px; font-size: 11px; color: #8a8a8a; line-height: 1.4; }
@media (max-width: 767px) {
  .ai-chat { font-size: 16px; }
  .ai-composer textarea { font-size: 16px; }
  .ai-chat-head { padding: 6px 6px 6px 8px; }
  .ai-icon-btn { min-width: 40px; height: 40px; font-size: 18px; }
  .ai-composer-bar .ai-icon-btn { min-width: 36px; height: 36px; }
  .ai-chat-list { padding: 8px 14px 12px; }
  .ai-chat-foot { padding: 6px 10px calc(10px + env(safe-area-inset-bottom)); }
}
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
  let code = null;
  text.split("\n").forEach((line, n) => {
    // A code block, drawn as it is written (its end may not have come yet).
    if (/^\s*```/.test(line)) {
      if (code) (blocks.push(h("pre", { key: n, className: "ai-code" }, h("code", null, code.join("\n")))), (code = null));
      else (flush(), (code = []));
      return;
    }
    if (code) return void code.push(line);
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
  if (code) blocks.push(h("pre", { key: "code", className: "ai-code" }, h("code", null, code.join("\n"))));
  return blocks;
}

/** Equations as models often write them, \(…\) and \[…\], made $…$ and $$…$$ as the page reads them. */
export function normalize(text) {
  return text.replace(/\\\[([\s\S]+?)\\\]/g, (_, m) => `\n$$\n${m.trim()}\n$$\n`).replace(/\\\((.+?)\\\)/g, (_, m) => `$${m.trim()}$`);
}

const fill = (text, vars) => text.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? ""));

export async function activate(nootion) {
  const { React } = nootion;
  const h = React.createElement;
  /** Small line icons for the buttons under an answer (paths of the Lucide set the app uses). */
  const ICONS = {
    insert: ["M9 10 4 15l5 5", "M20 4v7a4 4 0 0 1-4 4H4"],
    copy: ["M8 8h12v12H8z", "M4 16V4h12"],
    check: ["M20 6 9 17l-5-5"],
    redo: ["m15 14 5-5-5-5", "M20 9H9.5a5.5 5.5 0 0 0 0 11H13"],
    undo: ["M9 14 4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
    pencil: ["M12 20h9", "M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"],
    trash: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"],
    image: ["M3 5h18v14H3z", "m3 16 5-5 4 4 3-3 6 6", "M15.5 9h.01"],
    file: ["M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z", "M14 2v6h6"],
    plus: ["M12 5v14", "M5 12h14"],
    compose: ["M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7", "M18.4 2.6a2.1 2.1 0 0 1 3 3L12.5 14.5 8.5 15.5l1-4z"],
    close: ["M18 6 6 18", "m6 6 12 12"],
    caret: ["m6 9 6 6 6-6"],
    send: ["M12 19V5", "m6 11 6-6 6 6"],
    stop: ["M8 8h8v8H8z"],
    lines: ["M4 6h16", "M4 12h16", "M4 18h10"],
    analyze: ["M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14z", "m20 20-4-4", "M8.5 12.5v-2", "M11 12.5v-4", "M13.5 12.5v-3"],
    search: ["M11 4a7 7 0 1 1 0 14 7 7 0 0 1 0-14z", "m20 20-4-4"],
    inbox: ["M22 12h-6l-2 3h-4l-2-3H2", "M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"],
    todo: ["M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z", "m8.5 12 2.5 2.5 4.5-5"],
    plan: ["M9 6h12", "M9 12h12", "M9 18h12", "M4 6h.01", "M4 12h.01", "M4 18h.01"],
    layout: ["M4 4h16v16H4z", "M4 10h16", "M10 10v10"],
    translate: ["m5 8 6 6", "m4 14 6-6 2-3", "M2 5h12", "M7 2h1", "m22 22-5-10-5 10", "M14 18h6"],
    improve: ["m4 20 11-11", "M15 4v3", "M13.5 5.5h3", "M20 10v3", "M18.5 11.5h3", "M8 4v2", "M7 5h2"],
    more: ["M5 12h14", "m13 6 6 6-6 6"],
    chat: ["M21 11.5a8.4 8.4 0 0 1-12.2 7.5L3 21l2-5.8A8.5 8.5 0 1 1 21 11.5z"],
    quote: ["M4 5v14", "M9 7h11", "M9 12h11", "M9 17h7"],
  };
  /**
   * What an answer did (pages made, a page edited or deleted): a small card, its state at the top with what can be
   * done about it on the right, and the places it touched below.
   */
  const actCard = ({ tone = "done", glyph, title, actions = [], body = [], error }) =>
    h(
      "div",
      { className: "ai-act", "data-tone": tone },
      h(
        "div",
        { className: "ai-act-head" },
        h("span", { className: "ai-act-icon", "aria-hidden": true }, icon(glyph)),
        h("span", { className: "ai-act-title", title: typeof title === "string" ? title : undefined }, title),
        actions.filter(Boolean).length > 0 && h("span", { className: "ai-act-actions" }, ...actions.filter(Boolean)),
      ),
      body.filter(Boolean).length > 0 && h("div", { className: "ai-act-body" }, ...body.filter(Boolean)),
      error && h("div", { className: "ai-error", role: "alert" }, error),
    );
  /** A page the answer touched, opened on a click. */
  const pageLink = (id, title, onClick, key) =>
    h("button", { key, type: "button", className: "ai-change-link", title, onClick }, icon("file"), h("span", { className: "ai-change-text" }, title || "—"));
  /** The assistant's face: two eyes, a brow and a smile, drawn thin like the other icons. */
  const face = (size = 18) =>
    h(
      "svg",
      { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
      h("path", { d: "M5.5 8.2c1.2-1.4 3.2-1.4 4.4 0M14.1 7.4c1.3-1 3.1-.8 4.2.5M12.2 9.5l-1 5h1.9M8.2 17.6c2.2 1.5 5.4 1.5 7.6 0" }),
      h("path", { d: "M8 11.4v.2M16 11.4v.2", strokeWidth: 2.6 }),
    );
  const icon = (name, size = 14) =>
    h(
      "svg",
      { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: size > 14 ? 1.7 : 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
      ICONS[name].map((d) => h("path", { key: d, d })),
    );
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

  /** The words typed in the composer stay with the page they were typed on: leaving it and coming back keeps them. */
  const draftOf = (pageId) => (typeof pageId === "string" ? store.get(`assistant-draft:${pageId}`, "") : "");
  const keepDraft = (pageId, text) => {
    if (typeof pageId === "string") store.set(`assistant-draft:${pageId}`, text);
  };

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

  /** Reads a streamed answer of `path`; calls onText with all the text so far, and returns { text, error }. */
  async function streamFrom(path, body, signal, onText, onEvent) {
    const res = await nootion.fetch(path, { method: "POST", body, signal });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let all = "";
    let waiting = "";
    const take = (more) => {
      // An event is read once whole.
      waiting += more;
      const open = waiting.lastIndexOf("\u0002");
      const end = open >= 0 && waiting.indexOf("\u0003", open) < 0 ? open : waiting.length;
      const ready = waiting.slice(0, end);
      waiting = waiting.slice(end);
      let from = 0;
      for (const m of ready.matchAll(EVENTS)) {
        all += ready.slice(from, m.index);
        from = m.index + m[0].length;
        const event = JSON.parse(m[1]);
        if (event.clear) all = "";
        onEvent?.(event);
      }
      all += ready.slice(from);
    };
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      take(decoder.decode(value, { stream: true }));
      const cut = all.indexOf(ERROR_MARK);
      onText(cut >= 0 ? all.slice(0, cut) : all);
    }
    take(decoder.decode());
    const cut = all.indexOf(ERROR_MARK);
    return cut >= 0 ? { text: all.slice(0, cut), error: all.slice(cut + 1) } : { text: all, error: null };
  }

  /** An answer as page blocks (code, equations…), read once per text; null when the server can't. */
  const blockCache = new Map();
  const blocksOf = (text) => {
    const md = normalize(text.trim());
    if (!blockCache.has(md))
      blockCache.set(
        md,
        nootion
          .api("/content", { method: "POST", body: { text: md } })
          .then((r) => (Array.isArray(r.content) && r.content.length ? r.content : null))
          .catch(() => (blockCache.delete(md), null)),
      );
    return blockCache.get(md);
  };

  /** A finished answer drawn as the page draws it; the light preview while it is written. */
  /**
   * Links the model writes to a place of the page, [label](#find:exact words), as links the chat opens itself (an
   * address of this site, so that they survive the Markdown; see the chat's click).
   */
  /** Said beside a link to a place of the page the page doesn't hold (any more): nothing else would happen. */
  const notFound = (el) => {
    const r = el.getBoundingClientRect();
    const tip = document.createElement("div");
    tip.className = "ai-find-missing";
    tip.setAttribute("role", "status");
    tip.textContent = T.notInPage;
    tip.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 260))}px`;
    tip.style.top = `${r.bottom + 6}px`;
    document.body.append(tip);
    setTimeout(() => tip.remove(), 2600);
  };
  const findLinks = (text) => text.replace(/\]\(#find:([^)\n]+)\)/g, (_, q) => `](${location.origin}/__find#${encodeURIComponent(q.trim())})`);
  /** Links to notes, [title](/page/id), from asking all of them: absolute, so they survive the Markdown. */
  const pageLinks = (text) => text.replace(/\]\(\/page\/([\w-]+)\)/g, (_, id) => `](${location.origin}/page/${id})`);

  function Answer({ text, pending }) {
    const [blocks, setBlocks] = React.useState(null);
    React.useEffect(() => {
      setBlocks(null);
      if (pending || !text.trim()) return;
      let live = true;
      void blocksOf(pageLinks(findLinks(text))).then((b) => live && setBlocks(b));
      return () => {
        live = false;
      };
    }, [text, pending]);
    if (blocks) return h("div", { className: "ai-rich" }, h(nootion.ui.RichText, { content: blocks }));
    if (pending && !text) return h("div", { className: "ai-dots", role: "status", "aria-label": T.writing }, h("span"), h("span"), h("span"));
    return h("div", { className: "ai-answer" }, preview(h, normalize(text)), pending && h("span", { className: "ai-cursor", "aria-hidden": true }));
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
      else if (e.key === "Enter" && !(e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)) {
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
  /**
   * A small choice of the composer (the model, the reply's language): a chip that opens a list above it, searchable
   * when long. `options`: { value, label, hint? }.
   */
  function ChipMenu({ label, title, value, options, onChange, search }) {
    const [open, setOpen] = React.useState(false);
    const [q, setQ] = React.useState("");
    const [active, setActive] = React.useState(0);
    const ref = React.useRef(null);
    const list = React.useRef(null);
    React.useEffect(() => {
      if (!open) return;
      const away = (e) => !ref.current?.contains(e.target) && setOpen(false);
      document.addEventListener("mousedown", away);
      return () => document.removeEventListener("mousedown", away);
    }, [open]);
    const low = q.trim().toLowerCase();
    const shownOptions = low ? options.filter((o) => [o.label, o.hint, o.value].some((x) => String(x ?? "").toLowerCase().includes(low))) : options;
    React.useEffect(() => {
      list.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }, [active, open]);
    const openMenu = () => {
      setQ("");
      setActive(Math.max(0, options.findIndex((o) => o.value === value)));
      setOpen(true);
    };
    const pick = (o) => (onChange(o.value), setOpen(false));
    const onKey = (e) => {
      if (e.key === "Escape") (e.preventDefault(), e.stopPropagation(), setOpen(false));
      else if (e.key === "ArrowDown") (e.preventDefault(), setActive((a) => Math.min(shownOptions.length - 1, a + 1)));
      else if (e.key === "ArrowUp") (e.preventDefault(), setActive((a) => Math.max(0, a - 1)));
      else if (e.key === "Enter" && !(e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) && shownOptions[active]) (e.preventDefault(), pick(shownOptions[active]));
    };
    return h(
      "span",
      { className: "ai-chip-wrap", ref, onKeyDown: open ? onKey : undefined },
      h(
        "button",
        { type: "button", className: "ai-chip", title, "aria-label": title, "aria-haspopup": "listbox", "aria-expanded": open, onClick: () => (open ? setOpen(false) : openMenu()) },
        h("span", { className: "ai-chip-text" }, label),
        h("span", { className: "ai-chip-caret", "aria-hidden": true }, icon("caret", 12)),
      ),
      open &&
        h(
          "div",
          { className: "ai-menu ai-chip-menu", role: "dialog", "aria-label": title },
          h("div", { className: "ai-lang-sec" }, title),
          search &&
            h("input", {
              className: "ai-input ai-chip-search",
              value: q,
              autoFocus: true,
              placeholder: search,
              "aria-label": search,
              onChange: (e) => (setQ(e.target.value), setActive(0)),
            }),
          h(
            "div",
            { className: "ai-chip-list", role: "listbox", ref: list, tabIndex: search ? -1 : 0, autoFocus: !search },
            shownOptions.map((o, i) =>
              h(
                "button",
                {
                  key: o.value,
                  type: "button",
                  role: "option",
                  className: "ai-menu-item ai-chip-item",
                  "data-index": i,
                  "aria-selected": o.value === value,
                  "data-active": i === active || undefined,
                  onMouseEnter: () => setActive(i),
                  onClick: () => pick(o),
                },
                h("span", { className: "ai-chip-check", "aria-hidden": true }, o.value === value ? "✓" : ""),
                h("span", { className: "ai-chip-label" }, o.label),
                o.hint && h("small", null, o.hint),
              ),
            ),
          ),
        ),
    );
  }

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
    return h(ChipMenu, {
      label: current,
      title: T.model,
      value: current,
      search: list.models.length > 8 ? T.searchModel : null,
      options: list.models.map((m) => ({ value: m, label: m, hint: m === list.default ? T.defaultModel : null })),
      onChange: (m) => {
        const v = m === list.default ? null : m;
        store.set(LAST_MODEL, v);
        setValue(v ?? undefined);
      },
    });
  }

  // The person's conversations, newest first: kept with their account on the server, the same on every device.
  let history = [];
  const historyKey = () => `${HISTORY}:${info?.user ?? ""}`;
  const loadHistory = () => history;
  /** Reads the conversations again; those kept in this browser before are sent to the server once. */
  const syncHistory = async () => {
    try {
      const local = store.get(historyKey(), []).filter((c) => c && typeof c.id === "string" && Array.isArray(c.messages));
      if (local.length) {
        for (const chat of local.reverse()) await nootion.api("/chats", { method: "POST", body: { chat } });
        localStorage.removeItem(historyKey());
      }
      history = (await nootion.api("/chats")).chats ?? [];
    } catch {
      // Offline: the list known stays.
    }
    return history;
  };
  const saveChat = (chat) => {
    // Only what was said: messages still being written, or failed, are not kept.
    const messages = chat.messages
      .filter((m) => !m.pending && m.content)
      .map(({ role, content, quote, page, edited, undone, changes, editedPage, undoId, redoId, made, madeUndone, others, answered }) => ({
        role,
        content: content.slice(0, 20000),
        ...(quote ? { quote: quote.slice(0, 2000) } : {}),
        ...(page ? { page } : {}),
        // What the answer did, kept with it: its cards (and their undo) come back with the conversation.
        ...(edited ? { edited, undone, changes, editedPage, undoId, redoId } : {}),
        ...(made ? { made, madeUndone } : {}),
        ...(others ? { others: others.map(({ before: _b, error: _e, ...o }) => o) } : {}),
        ...(answered ? { answered } : {}),
      }));
    // A conversation without an answer yet (nothing asked, or no reply) isn't kept.
    if (!messages.some((m) => m.role === "assistant")) return;
    const before = history.find((c) => c.id === chat.id);
    // Opened again, unchanged: nothing to keep.
    if (before && JSON.stringify(before.messages) === JSON.stringify(messages)) return;
    const kept = { id: chat.id, title: chat.title, pageTitle: chat.pageTitle, messages, at: Date.now() };
    history = [kept, ...history.filter((c) => c.id !== chat.id)];
    nootion.api("/chats", { method: "POST", body: { chat: kept } }).catch(() => {});
  };
  const deleteChat = (id) => {
    history = history.filter((c) => c.id !== id);
    nootion.api("/chats/delete", { method: "POST", body: { id } }).catch(() => {});
  };
  const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const when = (at) => {
    const d = new Date(at);
    return d.toDateString() === new Date().toDateString()
      ? d.toLocaleTimeString(nootion.locale, { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString(nootion.locale, { month: "short", day: "numeric" });
  };

  /** Earlier conversations, to open one again (any page's) or delete it. */
  function HistoryMenu({ current, onOpen, onClose, onDeleteCurrent }) {
    const [items, setItems] = React.useState(loadHistory);
    const ref = React.useRef(null);
    // What was said on another device too.
    React.useEffect(() => {
      let live = true;
      void syncHistory().then((h) => live && setItems(h));
      return () => {
        live = false;
      };
    }, []);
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
                deleteChat(c.id);
                if (c.id === current) onDeleteCurrent();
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
          else if (e.key === "Enter" && !(e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) && list[active]) (e.preventDefault(), onPick(list[active]));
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
                h("span", { className: "ai-menu-title" }, `${p.icon && !p.icon.includes("/") ? `${p.icon} ` : ""}${p.title || "—"}`),
                p.path && h("small", null, p.path),
              ),
            ),
    );
  }

  /** The language of this person (their browser's), among those offered. */
  const ownLanguage = () => {
    const tag = navigator.language || "en";
    if (/^zh-(TW|HK|MO|Hant)/i.test(tag)) return "zh-Hant";
    if (/^zh/i.test(tag)) return "zh-Hans";
    return LANGUAGES.includes(tag) ? tag : (LANGUAGES.find((c) => c === tag.split("-")[0]) ?? "en");
  };
  /**
   * The language answers are written in: the one chosen for the AI in their account; without one, their own until
   * they choose another (remembered on this device); "" for the language of each question.
   */
  const chosenLanguage = () => nootion.aiLanguage?.();
  let replyChoice = null; // chosen in the composer, until the app is reopened, over the account's
  const replyLanguage = () => {
    if (replyChoice !== null) return replyChoice;
    if (chosenLanguage()) return english(chosenLanguage());
    const l = store.get(REPLY_LANGUAGE, null);
    return typeof l === "string" ? l : english(ownLanguage());
  };
  function ReplyLanguage() {
    const [value, setValue] = React.useState(replyLanguage);
    const options = [
      { value: "", label: T.auto },
      ...LANGUAGES.map((code) => ({ value: english(code), label: native(code), hint: shown(code) !== native(code) ? shown(code) : null })),
    ];
    return h(ChipMenu, {
      label: options.find((o) => o.value === value)?.label ?? T.auto,
      title: T.replyIn,
      value,
      search: T.searchLanguage,
      options,
      onChange: (v) => (chosenLanguage() ? (replyChoice = v) : store.set(REPLY_LANGUAGE, v), setValue(v)),
    });
  }

  /** Where an answer can go in the page: in place of the quote or below it (when there is one), the cursor, the end. */
  function InsertMenu({ ctx, text }) {
    const [open, setOpen] = React.useState(false);
    const ref = React.useRef(null);
    React.useEffect(() => {
      if (!open) return;
      const away = (e) => !ref.current?.contains(e.target) && setOpen(false);
      document.addEventListener("mousedown", away);
      return () => document.removeEventListener("mousedown", away);
    }, [open]);
    const put = async (where) => {
      setOpen(false);
      ctx.insertAt((await blocksOf(text)) ?? normalize(text.trim()), where);
    };
    const quoted = !!ctx.request?.quote && !!ctx.quote();
    const items = [
      ...(quoted
        ? [
            ["replace", T.insertReplace],
            ["below", T.insertBelowQuote],
          ]
        : []),
      ["cursor", T.insertCursor],
      ["end", T.insertEnd],
    ];
    return h(
      "span",
      { className: "ai-insert", ref },
      h(
        "button",
        { type: "button", className: "ai-btn ai-tool", "aria-haspopup": "menu", "aria-expanded": open, onClick: () => setOpen(!open) },
        icon("insert"),
        T.insert,
        icon("caret", 12),
      ),
      open &&
        h(
          "div",
          {
            className: "ai-menu ai-insert-menu",
            role: "menu",
            onKeyDown: (e) => e.key === "Escape" && (e.stopPropagation(), setOpen(false)),
          },
          items.map(([where, label]) =>
            h("button", { key: where, type: "button", role: "menuitem", className: "ai-menu-item", onClick: () => void put(where) }, label),
          ),
        ),
    );
  }

  // The conversation open, kept while the app is open: it follows the person from page to page, and its answer goes
  // on being written meanwhile.
  const blankChat = () => ({ id: newId(), title: "", pageTitle: "", messages: [] });
  /** The new page in an answer, between <page-edit> tags (still being written, or whole), and what is said around it. */
  const pageEditOf = (answer) => {
    // Any <page-edit> without a page attribute is the open page's, even with a title.
    const m = /<page-edit(?![^>]*\bpage=)[^>]*>\n?([\s\S]*?)(?:<\/page-edit>|$)/.exec(answer ?? "");
    return m ? { page: m[1], said: answer.replace(m[0], "").trim(), whole: m[0].includes("</page-edit>") } : null;
  };
  /**
   * A question the model asks back before going on, when it isn't sure what is wanted: <ask-user> the question, then up
   * to four <choice>…</choice> answers to pick, </ask-user>. What comes before it is said as usual.
   */
  const askOf = (answer) => {
    const m = /<ask-user>\s*([\s\S]*?)(<\/ask-user>|$)/.exec(answer ?? "");
    if (!m) return null;
    // A choice ends at its closing tag, or where the next one starts: some models close none, or only the last.
    const [asked, ...rest] = m[1].split(/<choice>/);
    let question = asked.replace(/<\/choice>/g, "").trim();
    let choices = rest.map((c) => c.split("</choice>")[0].trim()).filter(Boolean);
    if (!question) question = rest.map((c) => c.split("</choice>")[1]?.trim()).filter(Boolean).join("\n");
    // Or write them as a list under the question.
    if (!choices.length) {
      const ITEM = /^\s*(?:[-*•]|\d+[.)、]|[A-Da-d][.)、])\s*(\S.*)$/;
      const lines = question.split("\n");
      const items = lines.flatMap((l) => ITEM.exec(l)?.[1].trim() ?? []);
      if (items.length > 1 && !ITEM.test(lines[0])) {
        choices = items;
        question = lines.filter((l) => !ITEM.test(l)).join("\n").trim();
      }
    }
    return {
      said: (answer ?? "").slice(0, m.index).trim(),
      question,
      choices: choices.slice(0, 4),
      whole: !!m[2],
    };
  };
  /** A question asked back: answered by a click on a choice or in words, and the conversation goes on from there. */
  function AskCard({ q, answered, active, onAnswer }) {
    const [text, setText] = React.useState("");
    const send = (a) => {
      const v = a.trim();
      if (v && active) onAnswer(v);
    };
    return h(
      "div",
      { className: "ai-ask", "data-answered": answered ? "" : undefined },
      h("div", { className: "ai-ask-head" }, h("span", { className: "ai-ask-icon", "aria-hidden": true }, "?"), h("span", { className: "ai-ask-label" }, T.askLabel)),
      h("div", { className: "ai-ask-question" }, q.question),
      q.choices.length > 0 &&
        h(
          "div",
          { className: "ai-ask-choices" },
          ...q.choices.map((c, k) =>
            h(
              "button",
              { key: k, type: "button", className: "ai-ask-choice", "aria-pressed": answered === c, disabled: !active, onClick: () => send(c) },
              h("span", { className: "ai-ask-key", "aria-hidden": true }, String.fromCharCode(65 + k)),
              h("span", null, c),
            ),
          ),
        ),
      answered
        ? !q.choices.includes(answered) && h("div", { className: "ai-ask-given" }, "↳ ", answered)
        : active &&
            h(
              "form",
              {
                className: "ai-ask-other",
                onSubmit: (e) => {
                  e.preventDefault();
                  send(text);
                },
              },
              h("input", {
                className: "ai-input",
                value: text,
                placeholder: q.choices.length ? T.askOther : T.askReply,
                onChange: (e) => setText(e.target.value),
                autoFocus: !q.choices.length,
              }),
              h("button", { type: "submit", className: "ai-btn ai-primary", disabled: !text.trim() }, T.askSend),
            ),
    );
  }
  /** The new pages in an answer, between <new-page title="…"> and </new-page> (the last may still be being written). */
  const newPagesOf = (answer) =>
    [...(answer ?? "").matchAll(/<new-page(?:\s+title="([^"]*)")?\s*>\n?([\s\S]*?)(<\/new-page>|$)/g)].map((m) => ({
      title: (m[1] ?? "").trim(),
      text: m[2].trim(),
      whole: !!m[3],
    }));
  /** The answer without its new pages, nor its changes to other pages. */
  const withoutNewPages = (answer) =>
    (answer ?? "")
      .replace(/<new-page[\s\S]*?(<\/new-page>|$)/g, "")
      .replace(/<page-edit[^>]*\bpage="[\s\S]*?(<\/page-edit>|$)/g, "")
      .replace(/<delete-page[^>]*>|<delete-page[^>]*$/g, "")
      .trim();
  /** Changes to other pages than the open one: <page-edit page="ID" title="…"> … </page-edit>. */
  const otherEditsOf = (answer) =>
    [...(answer ?? "").matchAll(/<page-edit\b([^>]*\bpage="[^"]+"[^>]*)>\n?([\s\S]*?)(<\/page-edit>|$)/g)].map((m) => ({
      pageId: attrOf(m[1], "page"),
      title: attrOf(m[1], "title").trim(),
      text: m[2],
      whole: !!m[3],
    }));
  /** An attribute of a tag, in any order: name="value". */
  const attrOf = (attrs, name) => new RegExp(`\\b${name}="([^"]*)"`).exec(attrs)?.[1] ?? "";
  /** Pages the model asks to move to the trash: <delete-page id="ID" title="…"/>. */
  const deletesOf = (answer) =>
    [...(answer ?? "").matchAll(/<delete-page\b([^>]*)\/?>/g)]
      .map((m) => ({ pageId: attrOf(m[1], "id") || attrOf(m[1], "page"), title: attrOf(m[1], "title").trim() }))
      .filter((d) => d.pageId);
  /** Changes to other pages waiting for their page to be opened, to be shown there for review: by page. */
  const toReview = new Map();
  const patchOther = (chatId, index, k, patch) => {
    const others = (live.chat.messages[index]?.others ?? []).slice();
    if (!others[k]) return;
    others[k] = { ...others[k], ...patch };
    patchMessage(chatId, index, { others });
  };

  /**
   * Puts a page as it was kept under `id` (before an answer's change, or before that change was undone); what it held
   * until now is kept in its turn, under the `otherId` returned. The page open is written by its own editor.
   */
  const switchTo = async (ctx, pageId, id) => {
    const open = pageId === ctx.pageId;
    const r = await nootion.api("/undo", { method: "POST", body: { id, apply: !open, ...(open ? { now: ctx.content() } : {}) } });
    if (open) ctx.replaceAll(r.before);
    return r;
  };

  /** What the assistant is doing with a tool. */
  const stepText = ({ step, write }) =>
    write ? T.stepWrite : /database/.test(step) ? T.stepDatabase : /task|agenda/.test(step) ? T.stepTasks : /^read_/.test(step) ? T.readingPages : T.stepSearch;
  const patchAct = (chatId, index, k, patch) => {
    const acts = (live.chat.messages[index]?.acts ?? []).slice();
    if (!acts[k]) return;
    acts[k] = { ...acts[k], ...patch };
    patchMessage(chatId, index, { acts });
  };

  /** Something the assistant did with a tool: a row or a page made, a row, a page or a to-do changed. */
  function ToolAct({ a, ctx, onChange }) {
    const [busy, setBusy] = React.useState(false);
    const title = a.title || "—";
    const toggle = async () => {
      setBusy(true);
      try {
        if (a.kind === "made") await nootion.api(a.undone ? "/restore-pages" : "/trash-pages", { method: "POST", body: { ids: [a.id] } });
        else if (a.before) {
          const { before } = await nootion.api("/undo-row", { method: "POST", body: { databaseId: a.databaseId, rowId: a.id, values: a.before } });
          return onChange({ undone: !a.undone, before, error: null });
        } else {
          // The whole page goes back: what was written in it since too.
          if (!a.undone && !(await nootion.ask(T.undoConfirm))) return;
          const { otherId } = await switchTo(ctx, a.id, a.undoId);
          return onChange({ undone: !a.undone, undoId: otherId, error: null });
        }
        onChange({ undone: !a.undone, error: null });
      } catch (e) {
        onChange({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy(false);
      }
    };
    const made = a.kind === "made";
    const said = a.undone ? (made ? T.trashed : T.actUndone) : made ? T.actMade : a.note && !a.edited ? T.actTask : T.otherApplied;
    return actCard({
      tone: a.undone ? "off" : "done",
      glyph: a.undone ? (made ? "trash" : "undo") : made || (a.note && !a.edited) ? "plus" : "check",
      title: fill(said, { title: !a.undone && a.note ? a.note : title }),
      actions: [
        (made || a.before || a.undoId) &&
          h("button", { type: "button", className: "ai-btn ai-tool", disabled: busy, onClick: toggle }, icon(a.undone ? "redo" : "undo"), a.undone ? T.redoEdit : T.undoEdit),
      ],
      body: a.undone && made ? [] : [pageLink(a.id, title, () => ctx.reveal(a.id))],
      error: a.error,
    });
  }

  /**
   * A change the answer makes to another page: opened there for review (each part kept or undone, or all at once), or
   * put in place at once; undone from here while the app is open.
   */
  function OtherEdit({ o, ctx, onChange }) {
    const [busy, setBusy] = React.useState(false);
    const title = o.title || "—";
    const run = (job) => async () => {
      setBusy(true);
      try {
        await job();
      } catch (e) {
        onChange({ error: e instanceof Error ? e.message : String(e) });
      } finally {
        setBusy(false);
      }
    };
    const open = pageLink(o.pageId, title, () => ctx.reveal(o.pageId));
    const tool = (label, onClick, ico, cls = "") =>
      h("button", { type: "button", className: `ai-btn ai-tool ${cls}`, disabled: busy, onClick: run(onClick) }, ico && icon(ico), label);
    if (o.trash) {
      const trash = async () => {
        await nootion.api("/trash-pages", { method: "POST", body: { ids: [o.pageId] } });
        onChange({ state: "trashed", error: null });
      };
      const restore = async () => {
        await nootion.api("/restore-pages", { method: "POST", body: { ids: [o.pageId] } });
        onChange({ state: "restored", error: null });
      };
      if (o.state === "trashed")
        return actCard({ tone: "off", glyph: "trash", title: fill(T.trashed, { title }), actions: [tool(T.restorePage, restore, "undo")], error: o.error });
      if (o.state === "restored") return actCard({ glyph: "undo", title: fill(T.restored, { title }), body: [open], error: o.error });
      return actCard({ tone: "danger", glyph: "trash", title: fill(T.trashAsk, { title }), actions: [tool(T.trashDo, trash, null, "ai-danger")], body: [open], error: o.error });
    }
    if (o.state === "cut") return h("div", { className: "ai-error", role: "alert" }, `${fill(T.editOther, { title })}: ${T.editCut}`);
    if (o.state === "undone")
      return actCard({
        tone: "off",
        glyph: "undo",
        title: fill(T.otherUndone, { title }),
        actions: [
          o.redoId &&
            tool(
              T.redoEdit,
              async () => {
                const { otherId } = await switchTo(ctx, o.pageId, o.redoId);
                onChange({ state: "applied", undoId: otherId, redoId: null, error: null });
              },
              "redo",
            ),
        ],
        error: o.error,
      });
    if (o.state === "applied" || o.state === "reviewed")
      return actCard({
        glyph: "check",
        title: fill(T.otherApplied, { title }),
        actions: [
          (o.undoId || o.before) &&
            tool(
              T.undoEdit,
              async () => {
                if (!(await nootion.ask(T.undoConfirm))) return;
                let redoId = null;
                if (o.undoId) redoId = (await switchTo(ctx, o.pageId, o.undoId)).otherId;
                else await nootion.api("/apply-edit", { method: "POST", body: { pageId: o.pageId, content: o.before } });
                onChange({ state: "undone", before: null, undoId: null, redoId, error: null });
              },
              "undo",
            ),
        ],
        body: [open],
        error: o.error,
      });
    return actCard({
      tone: "ask",
      glyph: "pencil",
      title: fill(T.editOther, { title }),
      actions: [
        h(
          "button",
          {
            type: "button",
            className: "ai-btn ai-tool",
            onClick: () => {
              toReview.set(o.pageId, {
                text: o.text,
                done: (before, undoId) => onChange({ state: "reviewed", before, undoId, error: null }),
                fail: (e) => onChange({ error: e instanceof Error ? e.message : String(e) }),
              });
              ctx.reveal(o.pageId);
            },
          },
          T.reviewOpen,
        ),
        tool(
          T.applyNow,
          async () => {
            const { before, undoId } = await nootion.api("/apply-edit", { method: "POST", body: { pageId: o.pageId, text: o.text } });
            onChange({ state: "applied", before, undoId, error: null });
          },
          null,
          "ai-primary",
        ),
      ],
      error: o.error,
    });
  }
  /** The page as it was before an edit of the chat, by message, to undo it (while the app is open). */
  const undos = new Map();
  /** Put after an answer that changed the page, in what the model is sent back of the conversation. */
  const EDITED_TRACE = "[This answer changed the page with a <page-edit> block; <page> shows the page as it is now.]";
  // An answer whose change wasn't made (refused, or the same page): the model must not believe it was.
  const UNCHANGED_TRACE = "[This answer did NOT change the page: its edit was not applied. <page> shows the page as it is now; to change it, answer with a <page-edit> block.]";
  /** What an answer did with the tools, so that the next question can speak of it. */
  const actsTrace = (acts) =>
    `[Done with the tools in this answer: ${acts.map((a) => `${a.kind === "made" ? "made" : "changed"} "${a.note || a.title}" (id: ${a.id})${a.undone ? ", undone by the person since" : ""}`).join("; ")}.]`;
  /** What the model said, as it said it, for the next questions: what it changed, or that its change wasn't made. */
  const historyOf = (list) =>
    list
      .filter((m) => !m.error || (m.role === "assistant" && (m.content || m.acts?.length)))
      .map((m) => (m.acts?.length ? { ...m, content: `${m.content}\n\n${actsTrace(m.acts)}`.trim() } : m))
      .map((m) => (m.edited ? { ...m, content: `${m.content}\n\n${EDITED_TRACE}` } : m.unchanged || m.error ? { ...m, content: `${m.content}\n\n${UNCHANGED_TRACE}` } : m));
  /**
   * Some models write their question back as a tool call ("<tool_call><function=ask-user><parameter>…</ask-user>"):
   * read as the <ask-user> it means.
   */
  const asTags = (text) =>
    text
      .replace(/<tool_call>\s*<function=ask-user>\s*(?:<parameter[^>]*>)?/g, "<ask-user>\n")
      .replace(/<\/parameter>\s*(?=<\/ask-user>|<choice>)/g, "")
      .replace(/(<\/ask-user>)\s*(?:<\/function>)?\s*(?:<\/tool_call>)?/g, "$1")
      // Its choices written after it closed: inside it.
      .replace(/<\/ask-user>\s*((?:<choice>[\s\S]*?<\/choice>\s*)+)/g, "\n$1</ask-user>");
  const patchMessage = (chatId, index, patch) => {
    if (live.chat.id !== chatId) return;
    const messages = live.chat.messages.slice();
    messages[index] = { ...messages[index], ...patch };
    setLive({ chat: { ...live.chat, messages } });
  };
  const live = { chat: blankChat(), running: false, controller: null };
  const watchers = new Set();
  // The conversation is the same in every window and tab of the app: each change is sent to the others.
  const channel = typeof BroadcastChannel === "function" ? new BroadcastChannel("nootion-ai-chat") : null;
  const share = () => channel?.postMessage({ chat: live.chat, running: live.running });
  const setLive = (patch, remote = false) => {
    Object.assign(live, patch);
    if (!remote && !live.running) saveChat(live.chat);
    if (!remote && ("chat" in patch || "running" in patch)) share();
    watchers.forEach((w) => w());
  };
  if (channel) {
    channel.onmessage = ({ data }) => {
      if (data?.hello) return live.chat.messages.length && share();
      // An answer being written here isn't taken over by another window's conversation.
      if (data?.chat && !live.controller) setLive({ chat: data.chat, running: !!data.running }, true);
    };
    channel.postMessage({ hello: true });
    // A window closed while it was writing an answer doesn't leave the others waiting for it.
    addEventListener("pagehide", () => live.controller && channel.postMessage({ chat: live.chat, running: false }));
  }
  function useLive() {
    const [, tick] = React.useReducer((n) => n + 1, 0);
    React.useEffect(() => {
      watchers.add(tick);
      return () => void watchers.delete(tick);
    }, []);
    return live;
  }
  const closeChat = () => {
    live.controller?.abort();
    setLive({ chat: blankChat() });
  };
  async function answerInto(shown, extra, body, path = "/chat") {
    if (live.running) return;
    const c = new AbortController();
    const id = live.chat.id;
    setLive({
      running: true,
      controller: c,
      chat: {
        ...live.chat,
        title: live.chat.title || shown.slice(0, 80),
        pageTitle: live.chat.pageTitle || extra.page?.title || "",
        messages: [...live.chat.messages, { role: "user", content: shown, ...extra }, { role: "assistant", content: "", pending: true }],
      },
    });
    // Into the conversation asked in, as long as it is the one open.
    const update = (patch) => {
      if (live.chat.id !== id) return;
      const messages = live.chat.messages.slice();
      messages[messages.length - 1] = { ...messages[messages.length - 1], ...patch };
      setLive({ chat: { ...live.chat, messages } });
    };
    const acts = [];
    try {
      const { text, error } = await streamFrom(path, body, c.signal, (content) => update({ content }), (event) => {
        if (event.step) update({ step: event });
        if (event.act) {
          acts.push(event.act);
          update({ acts: [...acts] });
        }
      });
      update({ content: text, pending: false, error: error ?? (text.trim() || acts.length ? null : T.empty) });
    } catch (e) {
      if (c.signal.aborted) update({ pending: false, error: null, stopped: true });
      else update({ pending: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      if (live.controller === c) setLive({ running: false, controller: null });
      void refresh();
    }
  }

  /** Pictures sent with a conversation (the server keeps the latest ones too), and how long each may be once written out. */
  const MAX_IMAGES = 4;
  const MAX_IMAGE = 700_000;
  /** A picture made small enough to be sent (a JPEG, its longest side 1,568 px or less), as a data: address. */
  async function pictureOf(file) {
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      for (let side = 1568, quality = 0.9; ; side *= 0.8, quality = Math.max(0.6, quality - 0.1)) {
        const scale = Math.min(1, side / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const c = canvas.getContext("2d");
        // What is transparent is white, not black.
        c.fillStyle = "#fff";
        c.fillRect(0, 0, canvas.width, canvas.height);
        c.drawImage(img, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL("image/jpeg", quality);
        if (data.length <= MAX_IMAGE || side < 300) return data;
      }
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  const imageFiles = (data) => [...(data?.files ?? [])].filter((f) => f.type.startsWith("image/"));
  /** The messages as the server takes them, the latest pictures with them; not those a model has just refused. */
  const withImages = (list) => {
    let room = MAX_IMAGES;
    return list
      .map((m, i) => ({ m, refused: list[i + 1]?.role === "user" }))
      .reverse()
      .map(({ m, refused }) => {
        const sent = room > 0 && m.role === "user" && !refused && m.images ? m.images.slice(-room) : [];
        room -= sent.length;
        return { role: m.role, content: m.content, ...(sent.length ? { images: sent } : {}) };
      })
      .reverse();
  };

  /** A command's instructions, with what was typed after it. */
  const withExtra = (text, extra) => (extra ? `${text}\n\n${extra}` : text);

  /** The chat of the round button: questions about the page (and pages mentioned), answers to insert in it. */
  function Chat({ ctx }) {
    const { chat, running } = useLive();
    const messages = chat.messages;
    const [draft, setDraft] = React.useState(() => draftOf(ctx.pageId));
    const asrDraftRef = React.useRef(draft);
    asrDraftRef.current = draft;
    const [asrEnabled, setAsrEnabled] = React.useState(false);
    const [asrState, setAsrState] = React.useState("idle");
    const asrAnchorRef = React.useRef(null);
    const asrSessionRef = React.useRef(null);

    React.useEffect(() => {
      const bridge = typeof window !== "undefined" ? window.__nootionVoice : null;
      if (!bridge?.fetchStatus) return;
      let cancelled = false;
      bridge
        .fetchStatus()
        .then((s) => {
          if (!cancelled) setAsrEnabled(Boolean(s?.enabled));
        })
        .catch(() => {});
      return () => {
        cancelled = true;
      };
    }, []);

    React.useEffect(() => {
      const bridge = typeof window !== "undefined" ? window.__nootionVoice : null;
      if (!asrEnabled || !bridge?.createSession) return;
      const applyAsr = (text, isFinal) => {
        const prev = asrDraftRef.current;
        const el = box.current;
        const selStart = el && typeof el.selectionStart === "number" ? el.selectionStart : prev.length;
        const selEnd = el && typeof el.selectionEnd === "number" ? el.selectionEnd : selStart;
        const merged = bridge.mergeVoiceText(prev, asrAnchorRef.current, text, isFinal, { start: selStart, end: selEnd });
        asrDraftRef.current = merged.next;
        asrAnchorRef.current = merged.anchor;
        if (merged.next !== prev) {
          setDraft(merged.next);
          requestAnimationFrame(() => {
            if (box.current) {
              box.current.style.height = "auto";
              box.current.style.height = `${box.current.scrollHeight}px`;
              if (document.activeElement === box.current) {
                box.current.setSelectionRange(merged.caret, merged.caret);
              }
            }
          });
        }
      };
      const session = bridge.createSession({
        onState: (s) => setAsrState(s),
        onStart: () => {
          const el = box.current;
          if (el) {
            el.focus();
            const start = el.selectionStart ?? el.value.length;
            const end = el.selectionEnd ?? start;
            asrAnchorRef.current = { start, len: Math.max(0, end - start), lastRaw: "", detached: false };
          } else {
            asrAnchorRef.current = null;
          }
        },
        onPartial: (text) => applyAsr(text, false),
        onFinal: (text) => applyAsr(text, true),
        onEnd: () => {
          asrAnchorRef.current = null;
        },
        onError: (msg) => setVoiceNote({ error: msg }),
      });
      asrSessionRef.current = session;
      const unregister = bridge.registerShortcutTarget("assistant-panel", {
        priority: 30,
        isAvailable: () => asrEnabled && Boolean(box.current),
        isFocused: () => document.activeElement === box.current,
        start: () => void session.start(),
        stop: () => session.stop(),
      });
      return () => {
        unregister();
        session.destroy();
        asrSessionRef.current = null;
      };
    }, [asrEnabled]);
    const [copied, setCopied] = React.useState(-1);
    // A message already sent, being edited and asked again; or a failed answer, retried with another model.
    const [editing, setEditing] = React.useState(null); // { index, text }
    const [retrying, setRetrying] = React.useState(-1); // the failed answer's index
    // Choosing the language to translate the quote into.
    const [picking, setPicking] = React.useState(false);
    const [menu, setMenu] = React.useState(null); // "history" | "pages"
    const [refs, setRefs] = React.useState([]);
    // A command chosen with "/" (summarise, translate…): run when sent, with what is typed after it.
    const [command, setCommand] = React.useState(null);
    const [activeCmd, setActiveCmd] = React.useState(0);
    // The passage selected in the page (or quoted by an entry of its AI menu), sent with the questions until left out.
    const [context, setContext] = React.useState(() => ctx.request?.quote ?? ctx.selection());
    // A voice note being recorded ("recording"), or written out ("writing"); then a word on what came of it.
    const [voice, setVoice] = React.useState("idle");
    const [voiceNote, setVoiceNote] = React.useState(null); // { error } | { saved: pageId }
    // Pictures pasted, dropped or chosen, sent with the next question.
    const [pics, setPics] = React.useState([]);
    const [picError, setPicError] = React.useState(false);
    const [readingPics, setReading] = React.useState(0);
    const picker = React.useRef(null);
    const addPictures = async (files) => {
      setPicError(false);
      for (const file of files.slice(0, MAX_IMAGES)) {
        setReading((n) => n + 1);
        try {
          const data = await pictureOf(file);
          setPics((all) => (all.length >= MAX_IMAGES ? all : [...all, data]));
        } catch {
          setPicError(true);
        } finally {
          setReading((n) => n - 1);
        }
      }
      box.current?.focus();
    };
    const recorder = React.useRef(null);
    const list = React.useRef(null);
    const box = React.useRef(null);

    // Kept with the page: typed words survive switching pages and reloads, and stay on the page they were typed on.
    const draftRef = React.useRef(draft);
    draftRef.current = draft;
    const draftPage = React.useRef(ctx.pageId);
    React.useEffect(() => {
      if (draftPage.current !== ctx.pageId) {
        keepDraft(draftPage.current, draftRef.current);
        draftPage.current = ctx.pageId;
        const next = draftOf(ctx.pageId);
        draftRef.current = next;
        setDraft(next);
        return;
      }
      keepDraft(ctx.pageId, draft);
    }, [draft, ctx.pageId]);

    React.useEffect(() => {
      list.current?.scrollTo({ top: list.current.scrollHeight });
    }, [chat]);
    React.useEffect(() => {
      box.current?.focus({ preventScroll: true });
    }, []);

    const pageText = () => ctx.text();
    // `sent`: what the model is asked, when it says more than the question shown (a suggestion's exact instructions).
    const ask = async (question, quote = context, sent = null, images = pics) => {
      const q = question.trim();
      if (!q || live.running) return;
      // An answer that changed the page says so: the model sees that a change takes a <page-edit> block, not words.
      const history = [...historyOf(messages), { role: "user", content: sent ?? q, images }];
      setDraft("");
      setPics([]);
      setPicError(false);
      if (box.current) box.current.style.height = "auto";
      const before = ctx.content();
      const chatId = live.chat.id;
      await answerInto(
        q,
        { page: { id: ctx.pageId, title: ctx.title() }, ...(quote ? { quote } : {}), ...(images.length ? { images } : {}) },
        {
          pageId: ctx.pageId,
          title: ctx.title(),
          text: pageText().slice(0, MAX_PAGE),
          content: before,
          selection: quote,
          // Where the person is in the page: the assistant follows them from page to page and down the page.
          where: ctx.where ? ctx.where() : "",
          refs: refs.map((r) => r.id),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          model: chosenModel(),
          language: replyLanguage() || undefined,
          messages: withImages(history),
        },
      );
      await finishAnswer(images, before, chatId);
    };
    /**
     * What an answer leaves behind: its page edit put in place for review, edits of other pages and deletions
     * listed on it, new pages made. Both ask() and rerun() go through here, so asking again after editing a
     * sent message — or retrying a failed answer — lands page changes exactly like the first ask.
     */
    const finishAnswer = async (images, before, chatId) => {
      // The answer rewrote the page: it is put in place of the page, which can be had back.
      const index = live.chat.messages.length - 1;
      let answer = live.chat.id === chatId ? live.chat.messages[index] : null;
      if (answer?.error && !answer.content && images.length) patchMessage(chatId, index, { error: `${answer.error}\n${T.imageHint}` });
      if (!answer || answer.error || answer.stopped) return;
      // A <page-edit page="…"> naming the open page is its own edit.
      const own = asTags(answer.content).replace(/<page-edit\b([^>]*)>/g, (tag, attrs) => (attrOf(attrs, "page") === ctx.pageId ? "<page-edit>" : tag));
      if (own !== answer.content) {
        patchMessage(chatId, index, { content: own });
        answer = { ...answer, content: own };
      }
      const news = newPagesOf(answer.content);
      const others = ctx.canEdit
        ? [
            ...otherEditsOf(answer.content).map((o) => ({ pageId: o.pageId, title: o.title, text: o.text, state: o.whole ? "pending" : "cut" })),
            ...deletesOf(answer.content)
              .filter((d) => d.pageId !== ctx.pageId)
              .map((d) => ({ pageId: d.pageId, title: d.title, trash: true, state: "pending" })),
          ]
        : [];
      const content = withoutNewPages(answer.content);
      const edit = pageEditOf(content);
      // The page first, then the new pages: their links are added at the end of it, after the review starts.
      // What its tools wrote in the page meanwhile (a to-do…) is in it now.
      if (edit && ctx.canEdit) await applyEdit(edit, chatId, index, answer.acts?.length ? ctx.content() : before);
      if (others.length)
        patchMessage(chatId, index, {
          ...(edit ? {} : { content: content || T.pageEdited }),
          others,
        });
      if (news.length) await makePages(chatId, index, news, edit || others.length ? null : content, !!edit);
      else if (edit && !ctx.canEdit) patchMessage(chatId, index, { content: edit.said });
    };

    const makePages = async (chatId, index, pages, said, reviewing) => {
      const keep = said === null ? {} : { content: said || T.pagesMade };
      if (!ctx.canEdit) return patchMessage(chatId, index, keep);
      if (pages.some((p) => !p.whole)) return patchMessage(chatId, index, { ...keep, error: T.editCut });
      try {
        // While the page's edit is under review, their links are put in by the editor itself: written by the server,
        // they would come as a change from elsewhere, and the review (its "keep all / undo all") would be lost.
        const made = await nootion.api("/new-pages", {
          method: "POST",
          body: { pageId: ctx.pageId, link: !reviewing, pages: pages.map(({ title, text }) => ({ title, text })) },
        });
        if (reviewing)
          ctx.insertAt(
            made.pages.map((p) => ({ type: "paragraph", content: [{ type: "pageLink", attrs: { pageId: p.id, title: p.title } }] })),
            "end",
          );
        patchMessage(chatId, index, { ...keep, made: made.pages });
      } catch (e) {
        patchMessage(chatId, index, { ...keep, error: e instanceof Error ? e.message : String(e) });
        }
    };
    /**
     * Asks message i again, with new words if given: everything said after it goes away. Used both for editing a
     * message already sent and for asking a failed answer again (with the model chosen now — the chip beside the
     * retry counts as "change the model and try again").
     */
    const rerun = async (i, content, images) => {
      const q = String(content ?? "").trim();
      if (!q || live.running) return;
      const m = messages[i] ?? {};
      const imgs = Array.isArray(images) ? images : (Array.isArray(m.images) ? m.images : []);
      const qText = q;
      const history = [...historyOf(messages.slice(0, i)), { role: "user", content: q, images: imgs }];
      setEditing(null);
      setRetrying(-1);
      setLive({ chat: { ...live.chat, messages: messages.slice(0, i) } });
      const before = ctx.content();
      const chatId = live.chat.id;
      await answerInto(
        qText,
        { page: m.page, ...(m.quote ? { quote: m.quote } : {}), ...(imgs.length ? { images: imgs } : {}) },
        {
          pageId: ctx.pageId,
          title: ctx.title(),
          text: pageText().slice(0, MAX_PAGE),
          content: before,
          selection: m.quote ?? null,
          where: ctx.where ? ctx.where() : "",
          refs: refs.map((r) => r.id),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          model: chosenModel(),
          language: replyLanguage() || undefined,
          messages: withImages(history),
        },
      );
      await finishAnswer(imgs, before, chatId);
    };
    /** Puts an answer's <page-edit> in place of the page, for review. */
    const applyEdit = async (edit, chatId, index, before) => {
      const said = edit.said || T.pageEdited;
      if (!edit.whole) return patchMessage(chatId, index, { content: said, error: T.editCut });
      try {
        const { content, undoId } = await nootion.api("/edit-page", { method: "POST", body: { pageId: ctx.pageId, content: before, text: edit.page } });
        // Shown for review where the server offers it: each change kept or undone on its own, and listed in the answer.
        if (!ctx.reviewEdit) ctx.replaceAll(content);
        const changes = ctx.reviewEdit ? ctx.reviewEdit(content) : null;
        // Nothing to review: said so plainly, not as an error (and never "page edited").
        if (changes && !changes.length) return patchMessage(chatId, index, { content: edit.said ? `${edit.said}\n\n${T.noChange}` : T.noChange, unchanged: true });
        undos.set(`${chatId}:${index}`, { pageId: ctx.pageId, content: before });
        patchMessage(chatId, index, {
          content: said,
          edited: true,
          changes: changes ?? undefined,
          editedPage: { id: ctx.pageId, title: ctx.title() },
          ...(undoId ? { undoId } : {}),
        });
      } catch (e) {
        patchMessage(chatId, index, { content: said, error: e instanceof Error ? e.message : String(e) });
      }
    };
    // A question about all one's notes, not this page: the server searches them and answers with links.
    const askAll = async (question) => {
      const q = question.trim();
      if (!q || live.running) return;
      const history = [...messages.filter((m) => !m.error && !m.edited).map(({ role, content }) => ({ role, content })), { role: "user", content: q }];
      setDraft("");
      if (box.current) box.current.style.height = "auto";
      await answerInto(q, {}, { model: chosenModel(), language: replyLanguage() || undefined, messages: history }, "/ask-all");
    };
    // The voice note: recorded in the browser, written out by the server's speech-to-text service, put in the chat box.
    const _toggleVoice = async () => {
      setVoiceNote(null);
      if (voice === "recording") return recorder.current?.stop();
      if (voice !== "idle") return;
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      } catch {
        return setVoiceNote({ error: T.micDenied });
      }
      const rec = new MediaRecorder(stream, { audioBitsPerSecond: 32_000 });
      const parts = [];
      // A few minutes at most: what the server accepts.
      const timer = setTimeout(() => rec.state === "recording" && rec.stop(), 10 * 60_000);
      rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
      rec.onstop = async () => {
        clearTimeout(timer);
        stream.getTracks().forEach((t) => t.stop());
        setVoice("writing");
        try {
          const blob = new Blob(parts, { type: rec.mimeType || "audio/webm" });
          const audio = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
          });
          const { text } = await nootion.api("/transcribe", { method: "POST", body: { audio, type: blob.type } });
          if (text) setDraft((d) => (d.trim() ? `${d.trimEnd()} ${text}` : text));
          box.current?.focus();
        } catch (e) {
          setVoiceNote({ error: e instanceof Error ? e.message : String(e) });
        } finally {
          setVoice("idle");
        }
      };
      recorder.current = rec;
      rec.start();
      setVoice("recording");
    };
    React.useEffect(() => () => recorder.current?.state === "recording" && recorder.current.stop(), []);
    // What is in the chat box (a voice note's text…), kept in the Inbox instead of asked.
    const saveToInbox = async (text) => {
      const t = text.trim();
      if (!t) return;
      try {
        const { page } = await nootion.api("/inbox", { method: "POST", body: { text: t } });
        setDraft("");
        setVoiceNote({ saved: page?.id ?? null });
      } catch (e) {
        setVoiceNote({ error: e instanceof Error ? e.message : String(e) });
      }
    };
    // A change to this page asked from another one ("Open and review"): shown for review once its content is there.
    const latest = React.useRef(ctx);
    latest.current = ctx;
    React.useEffect(() => {
      const waiting = toReview.get(ctx.pageId);
      if (!waiting || !ctx.canEdit) return;
      let stopped = false;
      let tries = 0;
      const tryNow = async () => {
        if (stopped) return;
        // The context of the latest drawing: whether the content is there changes after this one.
        if (!(latest.current.ready?.() ?? true) && tries++ < 100) return void setTimeout(tryNow, 200);
        const ctx = latest.current;
        toReview.delete(ctx.pageId);
        const before = ctx.content();
        try {
          const { content, undoId } = await nootion.api("/edit-page", { method: "POST", body: { pageId: ctx.pageId, content: before, text: waiting.text } });
          if (ctx.reviewEdit) ctx.reviewEdit(content);
          else ctx.replaceAll(content);
          waiting.done(before, undoId);
        } catch (e) {
          waiting.fail(e);
        }
      };
      void tryNow();
      return () => void (stopped = true);
    }, [ctx.pageId]);
    // An entry of the selection's AI menu: the passage becomes the quote, and its question waits in the box.
    const preset = React.useRef(null);
    React.useEffect(() => {
      const r = ctx.request;
      if (!r?.quote) return;
      // On the next turn: an effect run twice (React's checks) asks once.
      const timer = setTimeout(() => {
        setContext(r.quote);
        setPicking(false);
        const question = { summarize: T.q_summarize, improve: T.q_improve, continue: T.q_continue }[r.action];
        // The passage is quoted and the question written in the box, to change or send: nothing is asked yet.
        preset.current = question ? { text: question, sent: r.action === "summarize" ? SUMMARY_QUOTE : null } : null;
        if (question) setDraft(question);
        if (r.action === "translate") setPicking(true);
        else box.current?.focus();
      });
      return () => clearTimeout(timer);
    }, [ctx.request?.n]);

    // Copied as Markdown and as the page's own HTML: pasted into a page, lists, checkboxes and headings stay.
    const copy = async (text, i) => {
      try {
        const html = async () => {
          const blocks = await blocksOf(withoutNewPages(text));
          return new Blob([blocks && nootion.ui.toHTML ? nootion.ui.toHTML(blocks) : ""], { type: "text/html" });
        };
        if (typeof ClipboardItem !== "undefined" && navigator.clipboard.write)
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }), "text/html": html() })]).catch(() => navigator.clipboard.writeText(text));
        else await navigator.clipboard.writeText(text);
        setCopied(i);
        setTimeout(() => setCopied(-1), 1500);
      } catch {
        // No clipboard here.
      }
    };
    const fresh = () => {
      closeChat();
      setPics([]);
      setPicking(false);
      setRefs([]);
      box.current?.focus();
    };

    // Only what matters to the person: not set up, today's limit, a page too long to be sent whole.
    const note = !info?.configured
      ? T.notConfigured
      : [
          info.limit ? fill(T.usage, { used: info.used, limit: info.limit }) : "",
          pageText().length > MAX_PAGE ? fill(T.chatCut, { max: MAX_PAGE.toLocaleString(nootion.locale) }) : "",
        ]
          .filter(Boolean)
          .join(" ");

    // The start's suggestions, and the commands of "/": `extra` is what is typed after the command.
    const commands = [
      { key: "summarize", icon: icon("lines", 18), label: T.s1, run: (extra) => ask(withExtra(T.s1, extra), context, withExtra(SUMMARY, extra)) },
      { key: "analyze", icon: icon("analyze", 18), label: T.s6, run: (extra) => ask(withExtra(T.s6, extra)) },
      { key: "inbox", icon: icon("inbox", 18), label: T.saveInbox, run: (extra) => saveToInbox(extra), slashOnly: true },
      // Typed after it, the question; chosen alone (a suggestion), it waits for the question.
      { key: "notes", icon: icon("search", 18), label: T.s8, run: (extra) => (extra ? askAll(extra) : chooseCommand(commands.find((c) => c.key === "notes"))) },
      { key: "todo", icon: icon("todo", 18), label: T.s2, run: (extra) => ask(withExtra(T.s2, extra)) },
      { key: "plan", icon: icon("plan", 18), label: T.s3, run: (extra) => ask(withExtra(T.s3, extra)), slashOnly: true },
      { key: "conclude", icon: icon("pencil", 18), label: T.s4, run: (extra) => ask(withExtra(T.s4, extra)) },
      ...(ctx.canEdit ? [{ key: "layout", icon: icon("layout", 18), label: T.s7, run: (extra) => ask(withExtra(T.s7, extra)) }] : []),
      // The same translation as the page's "…" menu, above the page; what follows is the language, when given.
      ...(ctx.hasText === false
        ? []
        : [{ key: "translate", icon: icon("translate", 18), label: T.s5, run: (extra) => nootion.openPagePanel({ action: "translate", view: true, data: { into: extra } }), slashOnly: true }]),
    ];
    const suggestions = commands.filter((c) => !c.slashOnly).map((c) => ({ ...c, run: () => c.run("") }));
    // "/…" typed at the start, before a command is chosen: the commands it matches.
    const slash = !command && /^\/(\S*)$/.exec(draft);
    const slashItems = slash
      ? commands.filter((c) => {
          const q = slash[1].toLowerCase();
          return !q || c.key.startsWith(q) || c.label.toLowerCase().includes(q);
        })
      : [];
    const chooseCommand = (c) => {
      setCommand(c);
      setDraft("");
      setActiveCmd(0);
      box.current?.focus();
    };
    // Sends the question, or runs the command (chosen, or typed whole: "/summarize in three lines").
    const submit = () => {
      const typed = !command && /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(draft.trim());
      const c = command ?? (typed && commands.find((x) => x.key === typed[1].toLowerCase()));
      if (readingPics) return;
      if (!c && !draft.trim() && pics.length) return void ask(T.imageAsk);
      if (!c) return void ask(draft, context, preset.current?.text === draft.trim() ? preset.current.sent : null);
      if (live.running) return;
      const extra = (command ? draft : (typed[2] ?? "")).trim();
      setCommand(null);
      setDraft("");
      void c.run(extra);
    };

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
        h("span", { className: "ai-spark", "aria-hidden": true }, face(20)),
        h("span", { className: "ai-chat-name" }, chat.title || T.newChat),
        h("span", { className: "ai-caret", "aria-hidden": true }, icon("caret")),
      ),
      h("button", { type: "button", className: "ai-icon-btn", title: T.newChat, "aria-label": T.newChat, onClick: fresh }, icon("compose", 18)),
      h("button", { type: "button", className: "ai-icon-btn", title: T.close, "aria-label": T.close, onClick: () => ctx.close() }, icon("close", 18)),
      menu === "history" &&
        h(HistoryMenu, {
          current: chat.id,
          onClose: () => setMenu(null),
          onOpen: (c) => {
            live.controller?.abort();
            setLive({ chat: c });
            setMenu(null);
          },
          onDeleteCurrent: () => (closeChat(), setMenu(null)),
        }),
    );

    const empty = h(
      "div",
      { className: "ai-empty" },
      h("div", { className: "ai-avatar", "aria-hidden": true }, face(28)),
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
        {
          className: "ai-chat-list",
          ref: list,
          "aria-live": "polite",
          // A link of an answer to a place of the page: the page shows it. Caught before the answer's own text, which
          // would open it as a link (from the mouse button going down).
          onMouseDownCapture: (e) => {
            if (e.target instanceof Element && e.target.closest(`a[href*="/__find#"], a[href^="${location.origin}/page/"]`)) e.stopPropagation();
          },
          onClickCapture: (e) => {
            const note = e.target instanceof Element ? e.target.closest(`a[href^="${location.origin}/page/"]`) : null;
            if (note && !e.ctrlKey && !e.metaKey && e.button === 0) {
              // Opened in the app, as a link of a page would be: the router follows the address.
              e.preventDefault();
              e.stopPropagation();
              window.history.pushState(null, "", new URL(note.href).pathname);
              dispatchEvent(new PopStateEvent("popstate"));
              return;
            }
            const a = e.target instanceof Element ? e.target.closest('a[href*="/__find#"]') : null;
            if (!a) return;
            e.preventDefault();
            e.stopPropagation();
            let words = "";
            try {
              words = decodeURIComponent(new URL(a.href).hash.slice(1));
            } catch {
              return;
            }
            if (words && ctx.reveal(ctx.pageId, words) === false) notFound(a);
          },
        },
        !messages.length && !picking && empty,
        messages.map((m, i) =>
          m.role === "user"
            ? h(
                "div",
                { key: i, className: "ai-msg-user", "aria-label": T.you },
                m.page &&
                  m.page.id !== messages.slice(0, i).findLast((x) => x.role === "user")?.page?.id &&
                  h(
                    "button",
                    { type: "button", className: "ai-msg-page", title: m.page.title, onClick: () => ctx.reveal(m.page.id) },
                    m.page.title || "—",
                  ),
                m.quote &&
                  h(
                    "button",
                    {
                      type: "button",
                      className: "ai-msg-quote",
                      title: m.quote,
                      onClick: () => (m.page ? ctx.reveal(m.page.id, m.quote) : undefined),
                    },
                    m.quote,
                  ),
                m.images?.length > 0 &&
                  h("div", { className: "ai-pics" }, m.images.map((src, k) => h("span", { key: k, className: "ai-pic" }, h("img", { src, alt: "" })))),
                editing?.index === i
                  ? h(
                      "div",
                      { className: "ai-msg-edit-box" },
                      h("textarea", {
                        className: "ai-input",
                        value: editing.text,
                        rows: 3,
                        autoFocus: true,
                        "aria-label": T.editMessage,
                        "data-msg-edit-input": i,
                        onChange: (e) => setEditing({ index: i, text: e.target.value }),
                        onKeyDown: (e) => {
                          if (e.key === "Escape") (e.stopPropagation(), setEditing(null));
                          else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void rerun(i, editing.text, m.images);
                        },
                      }),
                      h(
                        "div",
                        { className: "ai-msg-edit-actions" },
                        h(
                          "button",
                          {
                            type: "button",
                            className: "ai-btn ai-primary",
                            disabled: !editing.text.trim() || live.running,
                            "data-msg-resend": i,
                            onClick: () => void rerun(i, editing.text, m.images),
                          },
                          T.resend,
                        ),
                        h("button", { type: "button", className: "ai-btn", onClick: () => setEditing(null) }, T.cancel),
                      ),
                    )
                  : h(
                      React.Fragment,
                      null,
                      m.content,
                      !live.running &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "ai-msg-edit",
                            title: T.editMessage,
                            "aria-label": T.editMessage,
                            "data-msg-edit": i,
                            onClick: () => setEditing({ index: i, text: m.content }),
                          },
                          icon("pencil", 14),
                        ),
                    ),
              )
            : h(
                "div",
                { key: i, className: "ai-msg-bot" },
                // While a new page is written, only what is said about it shows.
                ...(() => {
                  const news = newPagesOf(m.content);
                  const others = m.others ? [] : [...otherEditsOf(m.content), ...(m.pending ? deletesOf(m.content) : [])];
                  const edit = pageEditOf(withoutNewPages(m.content));
                  if (m.pending && m.step && !m.content.trim())
                    return [h("div", { className: "ai-state ai-editing", role: "status" }, h("span", { className: "ai-spinner", "aria-hidden": true }), stepText(m.step))];
                  const back = !edit && !news.length && !others.length && askOf(m.content);
                  if (back)
                    return [
                      back.said && h(Answer, { key: "said", text: back.said, pending: false }),
                      back.whole
                        ? h(AskCard, {
                            key: "ask",
                            q: back,
                            answered: m.answered,
                            active: !m.answered && i === messages.length - 1 && !live.running,
                            onAnswer: (a) => {
                              patchMessage(chat.id, i, { answered: a });
                              void ask(a);
                            },
                          })
                        : h("div", { key: "dots", className: "ai-dots", role: "status", "aria-label": T.writing }, h("span"), h("span"), h("span")),
                    ];
                  if (!edit && !news.length && !others.length) return [h(Answer, { text: withoutNewPages(m.content), pending: !!m.pending })];
                  const said = edit ? edit.said : withoutNewPages(m.content);
                  return [
                    said && h(Answer, { text: said, pending: false }),
                    h(
                      "div",
                      { className: "ai-state ai-editing", role: "status" },
                      h("span", { className: "ai-spinner", "aria-hidden": true }),
                      edit || others.length ? T.editingPage : T.makingPages,
                    ),
                  ];
                })(),
                ...(m.acts ?? []).map((a, k) => h(ToolAct, { key: `t${k}`, a, ctx, onChange: (patch) => patchAct(chat.id, i, k, patch) })),
                Array.isArray(m.made) &&
                  m.made.length > 0 &&
                  actCard({
                    tone: m.madeUndone ? "off" : "done",
                    glyph: m.madeUndone ? "trash" : "plus",
                    title: m.madeUndone ? T.pagesUndone : T.pagesMadeAt.replace(/[:：]\s*$/, ""),
                    actions: [
                      !m.madeUndone &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "ai-btn ai-tool",
                            onClick: async () => {
                              try {
                                await nootion.api("/new-pages/undo", { method: "POST", body: { ids: m.made.map((p) => p.id) } });
                                patchMessage(chat.id, i, { madeUndone: true });
                              } catch (e) {
                                patchMessage(chat.id, i, { error: e instanceof Error ? e.message : String(e) });
                              }
                            },
                          },
                          icon("undo"),
                          T.undoPages,
                        ),
                      m.madeUndone &&
                        h(
                          "button",
                          {
                            type: "button",
                            className: "ai-btn ai-tool",
                            onClick: async () => {
                              try {
                                await nootion.api("/restore-pages", { method: "POST", body: { ids: m.made.map((p) => p.id) } });
                                patchMessage(chat.id, i, { madeUndone: false, error: null });
                              } catch (e) {
                                patchMessage(chat.id, i, { error: e instanceof Error ? e.message : String(e) });
                              }
                            },
                          },
                          icon("redo"),
                          T.redoEdit,
                        ),
                    ],
                    body: m.madeUndone ? [] : m.made.map((p) => pageLink(p.id, p.title, () => ctx.reveal(p.id), p.id)),
                  }),
                ...(m.others ?? []).map((o, k) => h(OtherEdit, { key: `o${k}`, o, ctx, onChange: (patch) => patchOther(chat.id, i, k, patch) })),
                m.edited &&
                  (() => {
                    const changes = !m.undone && Array.isArray(m.changes) ? m.changes : [];
                    const where = m.editedPage?.id ?? ctx.pageId;
                    const local = undos.get(`${chat.id}:${i}`);
                    const kept = changes.filter((c) => !c.removed && c.text);
                    const removed = changes.length - kept.length;
                    return actCard({
                      tone: m.undone ? "off" : "done",
                      glyph: m.undone ? "undo" : "pencil",
                      title: m.undone ? T.editUndone : T.pageEdited,
                      actions: [
                        !m.undone &&
                          (m.undoId || local?.pageId === ctx.pageId) &&
                          h(
                            "button",
                            {
                              type: "button",
                              className: "ai-btn ai-tool",
                              // Any time later, from any page: the page goes back to how it was before this answer.
                              onClick: async () => {
                                try {
                                  if (!(await nootion.ask(T.undoConfirm))) return;
                                  let redoId = null;
                                  if (m.undoId) redoId = (await switchTo(ctx, where, m.undoId)).otherId;
                                  else if (local) ctx.replaceAll(local.content);
                                  undos.delete(`${chat.id}:${i}`);
                                  patchMessage(chat.id, i, { undone: true, undoId: null, redoId, error: null });
                                } catch (e) {
                                  patchMessage(chat.id, i, { error: e instanceof Error ? e.message : String(e) });
                                }
                              },
                            },
                            icon("undo"),
                            T.undoEdit,
                          ),
                        m.undone &&
                          m.redoId &&
                          h(
                            "button",
                            {
                              type: "button",
                              className: "ai-btn ai-tool",
                              onClick: async () => {
                                try {
                                  const { otherId } = await switchTo(ctx, where, m.redoId);
                                  patchMessage(chat.id, i, { undone: false, undoId: otherId, redoId: null, error: null });
                                } catch (e) {
                                  patchMessage(chat.id, i, { error: e instanceof Error ? e.message : String(e) });
                                }
                              },
                            },
                            icon("redo"),
                            T.redoEdit,
                          ),
                      ],
                      // Where it changed: a click shows the place in the page; what was only removed is counted.
                      body: [
                        ...kept.map((c, k) =>
                          h(
                            "button",
                            { key: k, type: "button", className: "ai-change-link", title: c.text, onClick: (e) => ctx.reveal(where, c.text) === false && notFound(e.currentTarget) },
                            h("span", { className: "ai-change-num" }, k + 1),
                            h("span", { className: "ai-change-text" }, c.text.length > 28 ? `${c.text.slice(0, 28)}…` : c.text),
                          ),
                        ),
                        removed > 0 && h("span", { key: "removed", className: "ai-act-note" }, fill(T.removedCount, { count: removed })),
                      ],
                    });
                  })(),
                m.stopped && h("div", { className: "ai-state" }, T.stopped),
                m.error && h("div", { className: "ai-error", role: "alert" }, m.error),
                m.error &&
                  !live.running &&
                  (() => {
                    const prev = messages.slice(0, i).findLastIndex((x) => x.role === "user");
                    if (prev < 0) return null;
                    const q = messages[prev];
                    return retrying === i
                      ? h(
                          "div",
                          { className: "ai-msg-tools ai-retry-box" },
                          h(ModelSelect),
                          h(
                            "button",
                            { type: "button", className: "ai-btn ai-primary", "data-retry-confirm": i, onClick: () => void rerun(prev, q.content, q.images) },
                            icon("redo", 14),
                            T.retry,
                          ),
                          h("button", { type: "button", className: "ai-btn", onClick: () => setRetrying(-1) }, T.cancel),
                        )
                      : h(
                          "div",
                          { className: "ai-msg-tools" },
                          h(
                            "button",
                            { type: "button", className: "ai-btn", "data-retry": i, onClick: () => setRetrying(i) },
                            icon("redo", 14),
                            T.retry,
                          ),
                        );
                  })(),
                !m.pending &&
                  !m.edited &&
                  !m.others &&
                  !askOf(m.content) &&
                  m.content.trim() &&
                  h(
                    "div",
                    { className: "ai-msg-tools" },
                    ctx.canEdit && h(InsertMenu, { ctx, text: m.content }),
                    h(
                      "button",
                      { type: "button", className: "ai-btn ai-tool", onClick: () => copy(m.content, i) },
                      icon(copied === i ? "check" : "copy"),
                      copied === i ? T.copied : T.copy,
                    ),
                  ),
              ),
        ),
        picking &&
          h(
            "div",
            { className: "ai-msg-bot ai-picker" },
            h("div", { className: "ai-hello" }, T.translate),
            h(LanguagePicker, {
              onPick: (lang) => (setPicking(false), void ask(fill(T.q_translate, { lang: lang.label }))),
              onCancel: () => setPicking(false),
            }),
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
              submit();
            },
            onDragOver: (e) => {
              if ([...e.dataTransfer.items].some((i) => i.kind === "file")) e.preventDefault();
            },
            onDrop: (e) => {
              const files = imageFiles(e.dataTransfer);
              if (!files.length) return;
              e.preventDefault();
              e.stopPropagation();
              void addPictures(files);
            },
          },
          slashItems.length > 0 &&
            h(
              "div",
              { className: "ai-menu ai-slash", role: "listbox", "aria-label": T.commands },
              h("div", { className: "ai-lang-sec" }, T.commands),
              slashItems.map((c, i) =>
                h(
                  "button",
                  {
                    key: c.key,
                    type: "button",
                    role: "option",
                    className: "ai-suggestion",
                    "aria-selected": i === Math.min(activeCmd, slashItems.length - 1),
                    onMouseEnter: () => setActiveCmd(i),
                    // Keeps the focus in the box.
                    onMouseDown: (e) => e.preventDefault(),
                    onClick: () => chooseCommand(c),
                  },
                  h("span", { className: "ai-suggestion-icon", "aria-hidden": true }, c.icon),
                  h("span", { style: { flex: 1 } }, c.label),
                  h("small", { className: "ai-slash-key" }, `/${c.key}`),
                ),
              ),
            ),
          (context || refs.length > 0 || command) &&
            h(
              "div",
              { className: "ai-chips-row" },
              command &&
                h(
                  "span",
                  { className: "ai-ref ai-ref-cmd", title: command.label, "data-command": command.key },
                  h("span", { className: "ai-ref-icon", "aria-hidden": true }, command.icon),
                  h("span", { className: "ai-ref-text" }, command.label),
                  h("button", { type: "button", "aria-label": T.removeContext, onClick: () => (setCommand(null), box.current?.focus()) }, "×"),
                ),
              context &&
                h(
                  "span",
                  { className: "ai-ref", title: context },
                  h("span", { className: "ai-ref-icon", "aria-hidden": true }, icon("quote")),
                  h("span", { className: "ai-ref-text" }, context),
                  h("button", { type: "button", "aria-label": T.removeContext, title: T.removeContext, onClick: () => setContext("") }, "×"),
                ),
              refs.map((r) =>
                h(
                  "span",
                  { key: r.id, className: "ai-ref", title: r.path ? `${r.path} / ${r.title}` : r.title },
                  h("span", { className: "ai-ref-icon", "aria-hidden": true }, icon("file")),
                  h("span", { className: "ai-ref-text" }, r.title || "—"),
                  h("button", { type: "button", "aria-label": T.removeContext, onClick: () => setRefs((all) => all.filter((x) => x.id !== r.id)) }, "×"),
                ),
              ),
            ),
          pics.length > 0 &&
            h(
              "div",
              { className: "ai-pics", "data-pictures": "" },
              pics.map((src, i) =>
                h(
                  "span",
                  { key: i, className: "ai-pic" },
                  h("img", { src, alt: "" }),
                  h("button", { type: "button", title: T.removeImage, "aria-label": T.removeImage, onClick: () => setPics((all) => all.filter((_, k) => k !== i)) }, "×"),
                ),
              ),
            ),
          picError && h("div", { className: "ai-error", role: "alert" }, T.imageBad),
          h("textarea", {
            ref: box,
            rows: 1,
            value: draft,
            // A picture copied (a screenshot): sent with the question. Text copied with its picture (a spreadsheet's cells) stays text.
            onPaste: (e) => {
              const files = imageFiles(e.clipboardData);
              if (!files.length || e.clipboardData.getData("text/plain").trim()) return;
              e.preventDefault();
              void addPictures(files);
            },
            placeholder: command ? T.extraHint : T.askAi,
            "aria-label": T.chatHint,
            onChange: (e) => {
              setDraft(e.target.value);
              e.target.style.height = "auto";
              e.target.style.height = `${e.target.scrollHeight}px`;
            },
            onKeyDown: (e) => {
              const ime = e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229;
              if (slashItems.length && !ime && ["ArrowDown", "ArrowUp", "Enter", "Tab", "Escape"].includes(e.key)) {
                e.preventDefault();
                const at = Math.min(activeCmd, slashItems.length - 1);
                if (e.key === "ArrowDown") setActiveCmd((at + 1) % slashItems.length);
                else if (e.key === "ArrowUp") setActiveCmd((at - 1 + slashItems.length) % slashItems.length);
                else if (e.key === "Escape") (e.stopPropagation(), setDraft(""));
                else chooseCommand(slashItems[at]);
              } else if (e.key === "Backspace" && command && !draft) {
                setCommand(null);
              } else if (e.key === "Enter" && !e.shiftKey && !ime) {
                e.preventDefault();
                submit();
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
                title: T.commands,
                "aria-label": T.commands,
                "data-slash": "",
                onClick: () => (setCommand(null), setDraft("/"), box.current?.focus()),
              },
              "/",
            ),
            h("input", {
              ref: picker,
              type: "file",
              accept: "image/*",
              multiple: true,
              hidden: true,
              onChange: (e) => {
                const files = imageFiles(e.target);
                e.target.value = "";
                void addPictures(files);
              },
            }),
            h(
              "button",
              { type: "button", className: "ai-icon-btn", title: T.addImage, "aria-label": T.addImage, disabled: pics.length >= MAX_IMAGES, onClick: () => picker.current?.click() },
              icon("image"),
            ),
            // shortcut: the voice note button is hidden for now (toggleVoice stays); put it back here when wanted.
            draft.trim() &&
              !command &&
              h("button", { type: "button", className: "ai-icon-btn", title: T.saveInbox, "aria-label": T.saveInbox, "data-save-inbox": "", onClick: () => void saveToInbox(draft) }, icon("inbox", 16)),
            h(ReplyLanguage),
            h("span", { style: { flex: 1 } }),
            h(ModelSelect),
            asrEnabled &&
              h(
                "button",
                {
                  type: "button",
                  className: "ai-icon-btn",
                  "data-assistant-voice": "",
                  "aria-pressed": asrState !== "idle",
                  title: asrState === "recording" ? T.stop : "Voice input (Alt+Space)",
                  "aria-label": asrState === "recording" ? T.stop : "Voice input",
                  disabled: asrState === "stopping",
                  style: asrState !== "idle" ? { background: "var(--accent, #2563eb)", color: "#fff", borderRadius: "9999px" } : undefined,
                  onClick: () => asrSessionRef.current?.toggle(),
                },
                asrState === "recording"
                  ? h("span", { style: { width: 9, height: 9, borderRadius: 2, background: "currentColor", display: "inline-block" } })
                  : icon("mic", 16),
              ),
            running
              ? h("button", { type: "button", className: "ai-send", title: T.stop, "aria-label": T.stop, onClick: () => live.controller?.abort() }, h("span", { className: "ai-stop" }))
              : h(
                  "button",
                  { type: "submit", className: "ai-send", title: T.sendBtn, "aria-label": T.sendBtn, disabled: !(draft.trim() || command || pics.length) || readingPics > 0 || !info?.configured },
                  icon("send", 16),
                ),
          ),
        ),
        voiceNote &&
          h(
            "div",
            { className: "ai-chat-note", role: "status" },
            voiceNote.error ??
              (voiceNote.saved
                ? h(
                    "a",
                    {
                      href: `/page/${voiceNote.saved}`,
                      onClick: (e) => {
                        if (e.ctrlKey || e.metaKey) return;
                        e.preventDefault();
                        window.history.pushState(null, "", `/page/${voiceNote.saved}`);
                        dispatchEvent(new PopStateEvent("popstate"));
                      },
                    },
                    T.savedInbox,
                  )
                : T.savedInbox),
          ),
        note && h("div", { className: "ai-chat-note" }, note),
      ),
    );
  }

  /** The script most of a text is written in, as a language to translate from; null when it can't tell (Latin…). */
  const detectLanguage = (text) => {
    const sample = text.slice(0, 4000);
    const scripts = [
      ["ja", /[぀-ヿ]/g],
      ["ko", /[가-힯]/g],
      ["zh-Hans", /[一-鿿]/g],
      ["ru", /[Ѐ-ӿ]/g],
      ["ar", /[؀-ۿ]/g],
      ["he", /[֐-׿]/g],
      ["el", /[Ͱ-Ͽ]/g],
      ["th", /[฀-๿]/g],
      ["hi", /[ऀ-ॿ]/g],
    ];
    const counts = scripts.map(([code, re]) => [code, (sample.match(re) ?? []).length]);
    // Kana makes a text Japanese even among many kanji.
    if (counts[0][1] > 10) return "ja";
    const [code, n] = counts.slice(1).sort((a, b) => b[1] - a[1])[0];
    if (n > sample.replace(/\s/g, "").length * 0.2) return code;
    return /^[\x00-\x7f]*$/.test(sample) ? "en" : null;
  };
  /** Translations of pages while the app is open, by page and language: shown again at once. */
  const translations = new Map();
  const lastTranslation = new Map();
  /**
   * Translations under way, by page: they go on when the page is left (its view closes), and the view shows them again
   * on coming back. Each one tells its listeners as lines come.
   */
  const translationJobs = new Map();
  function startTranslation(pageId, key, lang, from, body) {
    translationJobs.get(pageId)?.c.abort();
    const c = new AbortController();
    const job = { key, from, c, result: { lang, from, title: "", content: null, done: 0, total: 0 }, error: null, over: false, subs: new Set() };
    const tellAll = () => job.subs.forEach((f) => f(job));
    translationJobs.set(pageId, job);
    void (async () => {
      try {
        const out = await streamFrom("/translate-page", body, c.signal, (text) => {
          const line = lastLine(text);
          if (line && !c.signal.aborted) (job.result = { lang, from, ...line }), tellAll();
        });
        if (c.signal.aborted) return;
        const line = lastLine(`${out.text}\n`);
        if (line) {
          const done = { lang, from, ...line };
          job.result = done;
          if (line.done === line.total) translations.set(key, done);
          lastTranslation.set(pageId, done);
        }
        job.error = out.error ?? (line ? null : T.empty);
      } catch (e) {
        if (!c.signal.aborted) job.error = e instanceof Error ? e.message : String(e);
      } finally {
        if (translationJobs.get(pageId) === job) translationJobs.delete(pageId);
        job.over = true;
        tellAll();
        void refresh();
      }
    })();
    return job;
  }

  /** The last line of a stream of JSON lines that is whole. */
  const lastLine = (text) => {
    const lines = text.split("\n");
    // The last piece is either empty or still being written.
    for (let i = lines.length - 2; i >= 0; i--) {
      try {
        return JSON.parse(lines[i]);
      } catch {
        // Not whole yet.
      }
    }
    return null;
  };

  /** The language a page is in: detected unless chosen. */
  function FromSelect({ detected, value, onChange, disabled, short }) {
    return h(
      "select",
      { className: "ai-tr-select", value, disabled, "aria-label": T.source, onChange: (e) => onChange(e.target.value) },
      h("option", { value: "" }, detected ? (short ? shown(detected) : fill(T.detected, { lang: shown(detected) })) : T.detect),
      LANGUAGES.map((code) => h("option", { key: code, value: code }, shown(code))),
    );
  }
  /** The language to translate into: the recent ones first. */
  function IntoSelect({ value, onChange, disabled, source }) {
    const list = intoList(source);
    return h(
      "select",
      {
        className: "ai-tr-select",
        value,
        disabled,
        "aria-label": T.target,
        onChange: (e) => {
          const lang = list.find((l) => l.name === e.target.value);
          if (lang) onChange(lang);
        },
      },
      list.map((l) => h("option", { key: l.name, value: l.name }, l.label)),
    );
  }
  /** The languages to translate into, the recent ones first, without the one translated from (an English name). */
  const intoList = (source) => {
    const recent = recentLanguages();
    const all = LANGUAGES.map((code) => ({ name: english(code), label: shown(code) })).filter((l) => !recent.some((r) => r.name === l.name));
    return [...recent, ...all].filter((l) => l.name !== source);
  };
  /** A language typed by name (in any language shown, its own, English or its code); else as typed. */
  const languageNamed = (q) => {
    const low = q.toLowerCase();
    const code = LANGUAGES.find((c) => [shown(c), native(c), english(c), c].some((x) => String(x).toLowerCase() === low));
    return code ? { name: english(code), label: shown(code) } : { name: q, label: q };
  };

  /** The language first offered: the last one chosen, else the person's own, never the one translated from. */
  const defaultInto = (source) => {
    const own = { name: english(ownLanguage()), label: shown(ownLanguage()) };
    return [recentLanguages()[0], own].find((l) => l && l.name !== source) ?? intoList(source)[0];
  };

  /** Where to translate the page from and into: a card under the page's "…" menu, where it was asked. */
  function TranslatePicker({ detected, from, setFrom, onPick, onCancel }) {
    const ref = React.useRef(null);
    const source = english(from || detected || "");
    const [into, setInto] = React.useState(() => defaultInto(source));
    // Another source language, the same as the target: another target.
    React.useEffect(() => {
      if (into.name === source) setInto(defaultInto(source));
    }, [source]);
    React.useEffect(() => {
      const away = (e) => !ref.current?.contains(e.target) && onCancel();
      // After the click that opened it.
      const timer = setTimeout(() => document.addEventListener("mousedown", away));
      return () => (clearTimeout(timer), document.removeEventListener("mousedown", away));
    }, []);
    const go = () => (remember(into), onPick(into));
    return h(
      "form",
      {
        className: "ai-tr-card ai-tr-float",
        ref,
        "data-assistant-translate": "",
        role: "dialog",
        "aria-label": T.translateBtn,
        onSubmit: (e) => (e.preventDefault(), go()),
        onKeyDown: (e) => e.key === "Escape" && (e.stopPropagation(), onCancel()),
      },
      h("div", { className: "ai-tr-title" }, T.translateBtn),
      h(
        "div",
        { className: "ai-tr-grid" },
        h("span", null, T.source),
        h(FromSelect, { detected, value: from, onChange: setFrom }),
        h("span", null, T.target),
        h(IntoSelect, { value: into.name, source, onChange: setInto }),
      ),
      !info?.configured && h("div", { className: "ai-error" }, T.notConfigured),
      h(
        "div",
        { className: "ai-tr-actions" },
        h("button", { type: "button", className: "ai-tr-link", onClick: onCancel }, T.close),
        h("button", { type: "submit", className: "ai-tr-go", disabled: !info?.configured, autoFocus: true }, T.go),
      ),
    );
  }

  /**
   * The page translated, shown in place of it as a browser does: only the text of its blocks is translated, so that
   * its layout and equations stay as they are. The original is a click away; the translation can be kept as a subpage.
   */
  function TranslateView({ ctx }) {
    const detected = React.useMemo(() => detectLanguage(ctx.text()), []);
    const kept = lastTranslation.get(ctx.pageId);
    // A translation of this page still going (started before the page was left): shown as it goes on.
    const [job, setJob] = React.useState(() => translationJobs.get(ctx.pageId) ?? null);
    const [fromState, setFrom] = React.useState(job?.from ?? kept?.from ?? "");
    const [result, setResult] = React.useState(job?.result ?? kept ?? null); // { lang, title, content, done, total }
    const [picking, setPicking] = React.useState(!kept && !job);
    const running = !!job;
    const [original, setOriginal] = React.useState(false);
    const [error, setError] = React.useState(null);
    const [saving, setSaving] = React.useState(false);
    React.useEffect(() => {
      if (!job) return;
      const follow = (j) => {
        setResult(j.result);
        if (!j.over) return;
        setError(j.error);
        setJob(null);
      };
      job.subs.add(follow);
      follow(job);
      return () => void job.subs.delete(follow);
    }, [job]);
    // The page is hidden while its translation is shown, or awaited (lines in its place meanwhile).
    const showing = !!result?.content && !original;
    const waiting = running && !result?.content && !original;
    React.useEffect(() => ctx.showPage(!showing && !waiting), [showing, waiting]);
    // The translated title in place of the page's.
    const title = showing && result.title ? result.title : null;
    React.useEffect(() => ctx.showTitle?.(title), [title]);
    React.useEffect(() => () => (ctx.showPage(true), ctx.showTitle?.(null)), []);

    const run = async (lang, from = fromState) => {
      setPicking(false);
      setOriginal(false);
      setError(null);
      const key = `${ctx.pageId}:${lang.name}`;
      const cached = translations.get(key);
      if (cached && cached.from === from) return (setResult(cached), lastTranslation.set(ctx.pageId, cached));
      const going = translationJobs.get(ctx.pageId);
      if (going && going.key === key && going.from === from) return setJob(going);
      const source = from || detected;
      setResult({ lang, from, title: "", content: null, done: 0, total: 0 });
      setJob(
        startTranslation(ctx.pageId, key, lang, from, {
          pageId: ctx.pageId,
          language: lang.name,
          from: source ? english(source) : undefined,
          title: ctx.title(),
          content: ctx.content(),
          model: chosenModel(),
        }),
      );
    };
    const save = async () => {
      setSaving(true);
      try {
        const title = `${result.title || ctx.title()} (${result.lang.label})`;
        const { id } = await nootion.api("/translate-page/save", { method: "POST", body: { pageId: ctx.pageId, title, content: result.content } });
        ctx.reveal(id);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setSaving(false);
      }
    };

    // Asked from the chat ("/translate japanese"): that language at once; without one, the picker as from the menu.
    React.useEffect(() => {
      const into = ctx.request?.data?.into;
      if (typeof into !== "string" || !into.trim()) return;
      const lang = languageNamed(into.trim());
      remember(lang);
      void run(lang);
    }, [ctx.request?.n]);

    const picker =
      picking &&
      h(TranslatePicker, {
        detected,
        from: fromState,
        setFrom,
        onPick: (l) => void run(l),
        onCancel: () => (result ? setPicking(false) : ctx.close()),
      });
    if (!result) return picker || null;

    const progress = running && result.total ? ` ${result.done}/${result.total}` : "";
    return h(
      "div",
      { className: "ai-tr", "data-assistant-translate": result.lang.name },
      picker,
      h(
        "div",
        { className: "ai-tr-bar" },
        h("span", { "aria-hidden": true }, icon("translate", 16)),
        h(FromSelect, {
          detected,
          short: true,
          value: fromState,
          disabled: running,
          onChange: (f) => {
            setFrom(f);
            const source = english(f || detected || "");
            void run(result.lang.name === source ? defaultInto(source) : result.lang, f);
          },
        }),
        h("span", { className: "ai-tr-arrow", "aria-hidden": true }, "→"),
        h(IntoSelect, {
          value: result.lang.name,
          source: english(fromState || detected || ""),
          disabled: running,
          onChange: (l) => (remember(l), void run(l)),
        }),
        running && h("span", { className: "ai-state ai-tr-state", role: "status" }, h("span", { className: "ai-spinner", "aria-hidden": true }), `${T.translating}${progress}`),
        h("span", { className: "ai-tr-sep", "aria-hidden": true }),
        running && h("button", { type: "button", className: "ai-tr-link", onClick: () => job?.c.abort() }, T.stopTranslation),
        result.content &&
          h(
            "button",
            { type: "button", className: "ai-tr-link", "aria-pressed": original, onClick: () => setOriginal(!original) },
            original ? T.showTranslation : T.showOriginal,
          ),
        !running &&
          ctx.canEdit &&
          result.content &&
          h(
            "button",
            { type: "button", className: "ai-tr-link", disabled: saving, title: T.createSubpage, "aria-label": T.createSubpage, onClick: () => void save() },
            h("span", { className: "ai-tr-long" }, T.createSubpage),
            h("span", { className: "ai-tr-short", "aria-hidden": true }, "＋📄"),
          ),
        h("button", { type: "button", className: "ai-icon-btn", title: T.close, "aria-label": T.close, onClick: () => ctx.close() }, icon("close", 18)),
        running &&
          h(
            "span",
            { className: "ai-tr-progress", "aria-hidden": true },
            h("span", { style: result.total ? { width: `${Math.max(4, (100 * result.done) / result.total)}%` } : { width: "30%", animation: "ai-slide 1.2s ease-in-out infinite" } }),
          ),
      ),
      // Until the first piece is translated: lines in place of it.
      waiting &&
        h(
          "div",
          { className: "ai-skeleton", "aria-hidden": true },
          [92, 78, 85, 60, 88, 70].map((w, i) => h("span", { key: i, style: { width: `${w}%` } })),
        ),
      error && h("div", { className: "ai-error", role: "alert" }, error),
      showing &&
        h(
          "div",
          { className: "ai-tr-page" },
          h(nootion.ui.RichText, { content: result.content }),
        ),
    );
  }

  nootion.registerPagePanel({
    label: T.chat,
    icon: face(28),
    visible: () => !!info?.available,
    // The chat draws its own bar: its conversations, a new one, close.
    ownHeader: true,
    // Also in the page's "…" menu: the page translated in place of it, as a browser does.
    menu: [{ label: T.translateBtn, icon: icon("translate", 16), action: "translate", view: true }],
    render: (ctx) => h(Chat, { ctx }),
    renderView: (ctx) => h(TranslateView, { key: ctx.pageId, ctx }),
  });

  // The selection's AI menu asks the chat beside the page, the passage quoted.
  const entry = (id, glyph) => ({ id, icon: icon(glyph, 18), label: T[id], run: () => nootion.openPagePanel({ action: id, quote: true }) });

  nootion.registerSelectionMenu({
    label: T.menu,
    icon: face(18),
    visible: () => !!info?.available,
    actions: [entry("summarize", "lines"), entry("translate", "translate"), entry("improve", "improve"), entry("continue", "more"), entry("ask", "chat")],
  });
}
