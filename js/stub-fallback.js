// Crosslinker cleavage stubs (MS:1003390) for mzIdentML writers that do not put them on the peptide's
// crosslinker modification: several or shared search modification references, a protocol-level
// fallback, the filter for strings the annotator cannot read, and the formatting warnings.
// Permissive: whatever well-formed definitions are found are all used; nothing is invented.

const DONOR = "MS:1002509";
const ACCEPTOR = "MS:1002510";
const SEARCH_MODIFICATION_ID = "MS:1003392";
const CLEAVAGE = "MS:1003390";

const has = (object, key) => object !== null && typeof object === "object" && Object.prototype.hasOwnProperty.call(object, key);

/**
 * One CV value or several (one is stored as a value, several as a list)
 * @param {*} value - Stored CV value
 * @returns {Array<*>} The values, [] if undefined or null
 */
export const cvValues = value => (value === undefined || value === null ? [] : (Array.isArray(value) ? value : [value]));

/**
 * Add the stubs not already in a list, in order
 * @param {Array<string>} list - Changed
 * @param {Array<string>} stubs - Stubs to add
 * @returns {void}
 */
export function addStubs(list, stubs) {
    for (const stub of stubs) {
        if (!list.includes(stub)) {
            list.push(stub);
        }
    }
}

// Python float() syntax, which the annotator uses for the mass: surrounding whitespace (str.isspace), sign,
// decimal digits with single underscores between them, optional fraction and exponent, or inf / infinity / nan
const PY_SPACE = "[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]*";
const DIGITS = "\\p{Nd}(?:_?\\p{Nd})*";
const PY_FLOAT = new RegExp("^" + PY_SPACE + "[+-]?(?:(?:" + DIGITS + "(?:\\.(?:" + DIGITS + ")?)?|\\." + DIGITS + ")(?:[eE][+-]?"
    + DIGITS + ")?|inf|infinity|nan)" + PY_SPACE + "$", "iu");

// xicommon Stub.name: re.match("^[a-zA-Z0-9]$") (Python "$" also matches before a final newline)
const LABEL = /^[a-zA-Z0-9]\n?$/;

/**
 * Whether the annotator can read a stub: it splits it on ":" and fails unless there are exactly three parts
 * and float() accepts the second (xi2annotator annotation.py, create_config_from_json_format), and the
 * whole spectrum fails unless the first is one ASCII letter or digit (xicommon Stub.name).
 * @param {*} stub - A recorded MS:1003390 value
 * @returns {boolean}
 */
export function annotatorReadable(stub) {
    const parts = typeof stub === "string" ? stub.split(":") : [];
    return parts.length === 3 && LABEL.test(parts[0]) && PY_FLOAT.test(parts[1]);
}

/**
 * The stubs the annotator can read; the others are noted as an invalid definition
 * @param {Array<string>} stubs - Recorded values
 * @param {string} where - Where they are recorded, for the message
 * @param {Array<Array>} notes - [code, ...arguments] list to add to
 * @returns {Array<string>}
 */
export function readableStubs(stubs, where, notes) {
    const dropped = stubs.filter(s => !annotatorReadable(s));
    if (dropped.length) {
        notes.push(["invalidDefinition", where, dropped]);
    }
    return stubs.filter(annotatorReadable);
}

/**
 * Comparison key, equal for definitions that differ only in formatting (mass written differently,
 * partners repeated or in another order)
 * @param {string} stub - A readable stub
 * @returns {string}
 */
export function stubKey(stub) {
    const [label, mass, partners] = stub.split(":");
    const text = mass.trim().replace(/_/g, "").toLowerCase();
    const number = Number(text);
    return label + ":" + (Number.isNaN(number) ? text : number) + ":" + Array.from(new Set(partners)).sort().join("");
}

// recorded values that are not non-empty strings are ignored, as on peptides
const stubs = searchModification => cvValues((searchModification.accessions ?? {})[CLEAVAGE]).filter(v => typeof v === "string" && v !== "");

/**
 * The stubs of the search modifications with these search modification ids (MS:1003393 -> MS:1003392),
 * merged; an id shared by search modifications with different stubs gives all of them.
 * @param {Array<Object>} searchModifications - The match protocol's search modifications
 * @param {Array<string>} refs - Search modification ids
 * @returns {{stubs: Array<string>, notes: Array<Array>}}
 */
export function referencedStubs(searchModifications, refs) {
    const result = {stubs: [], notes: []};
    for (const ref of refs) {
        const found = searchModifications.filter(sm => {
            const id = (sm.accessions ?? {})[SEARCH_MODIFICATION_ID];
            return id !== undefined && id !== null && String(id) === ref;
        });
        if (!found.length) {
            result.notes.push(["brokenReference", ref]);
        } else if (found.some(sm => JSON.stringify(stubs(sm)) !== JSON.stringify(stubs(found[0])))) {
            result.notes.push(["ambiguousReference", ref]);
        }
        for (const sm of found) {
            addStubs(result.stubs, readableStubs(stubs(sm), "a protocol search modification", result.notes));
        }
    }
    return result;
}

/**
 * Protocol-level fallback for crosslinker modifications with neither their own stubs nor a reference.
 * The protocol's reagents are its crosslinker search modifications grouped by their donor / acceptor
 * value (search modifications that are both, or have no single value, are not grouped). With 0 or 1
 * reagent, every stub of the protocol's search modifications is used. With more, only the stubs of the
 * reagents named by the match's reagent accessions (non-PSI-MS terms such as XLMOD or UNIMOD on its
 * crosslinker modifications); none if no reagent is named. The reagent is never guessed from the mass.
 * @param {Object} match - The spectrum match
 * @param {Array<Object>} searchModifications - The match protocol's search modifications
 * @returns {{stubs: Array<string>, notes: Array<Array>, reagents: number}}
 */
export function protocolFallback(match, searchModifications) {
    const result = {stubs: [], notes: [], reagents: 0};
    const reagentOf = new Map(); // search modification -> reagent id
    const accessionsOf = new Map(); // reagent id -> its reagent accessions
    for (const sm of searchModifications) {
        const accessions = sm.accessions ?? {};
        if (has(accessions, DONOR) === has(accessions, ACCEPTOR)) {
            continue;
        }
        const id = accessions[has(accessions, DONOR) ? DONOR : ACCEPTOR];
        if (typeof id === "string" || typeof id === "number") {
            reagentOf.set(sm, String(id));
            accessionsOf.set(String(id), (accessionsOf.get(String(id)) ?? []).concat(Object.keys(accessions).filter(a => !a.startsWith("MS:"))));
        }
    }
    result.reagents = accessionsOf.size;
    let used = searchModifications;
    if (accessionsOf.size > 1) {
        const named = new Set();
        for (const peptide of match.matchedPeptides) {
            for (const cvs of peptide.mod_acc.filter(a => has(a, DONOR) || has(a, ACCEPTOR))) {
                Object.keys(cvs).filter(a => !a.startsWith("MS:")).forEach(a => named.add(a));
            }
        }
        const reagents = new Set([...accessionsOf].filter(([, accessions]) => accessions.some(a => named.has(a))).map(([id]) => id));
        if (!reagents.size) {
            result.notes.push([named.size ? "noFallbackCandidate" : "unidentifiedReagent"]);
        }
        used = searchModifications.filter(sm => reagents.has(reagentOf.get(sm)));
        // several named reagents with different stubs (one reagent with different stubs on its two ends is normal)
        const set = id => Array.from(new Set(searchModifications.filter(sm => reagentOf.get(sm) === id)
            .flatMap(sm => stubs(sm).filter(annotatorReadable).map(stubKey)))).sort().join("|");
        if (new Set([...reagents].map(set)).size > 1) {
            result.notes.push(["severalFallbackSets"]);
        }
    }
    for (const sm of used) {
        addStubs(result.stubs, readableStubs(stubs(sm), "a protocol search modification", result.notes));
    }
    return result;
}

/**
 * Whether any of the protocol's search modifications records stubs
 * @param {Array<Object>} searchModifications
 * @returns {boolean}
 */
export const protocolHasStubs = searchModifications => searchModifications.some(sm => stubs(sm).length > 0);

const PREFIX = protocolRef => "mzIdentML formatting warning: Spectrum annotation (protocol " + String(protocolRef) + "): ";

/**
 * Message texts (plain text: escape before showing as HTML), by message type
 * @type {Object<string, function(...*): string>}
 */
export const stubMessages = {
    noDonorAcceptor: ref => PREFIX(ref)
        + "a crosslinked match has no donor/acceptor annotation on its peptides, so no cleavage stubs can be assigned.",
    noDonorAcceptorProtocolStubs: ref => PREFIX(ref)
        + "a crosslinked match has no donor/acceptor annotation on its peptides; the protocol's crosslinker cleavage stubs are used.",
    brokenReference: (ref, id) => PREFIX(ref)
        + "a crosslinker modification refers to a search modification that does not exist in this protocol (reference " + String(id)
        + "), so its cleavage stubs could not be looked up.",
    ambiguousReference: (ref, id) => PREFIX(ref)
        + "a crosslinker modification refers to a search modification ID (" + String(id)
        + ") that several search modifications share with different cleavage stubs; all of them are tried.",
    invalidDefinition: (ref, where, invalid) => PREFIX(ref)
        + "crosslinker cleavage stub definitions (MS:1003390) on " + where + " that are not of the form <name>:<mass>:<pairs with>"
        + " with a numeric mass were ignored: " + invalid.map(x => JSON.stringify(x)).join(", ") + ".",
    conflictingDefinition: (ref, label, texts) => PREFIX(ref)
        + "crosslinker cleavage stub " + label + " is defined in different ways (" + texts.join(", ") + "); all of them are tried.",
    severalFallbackSets: ref => PREFIX(ref)
        + "the protocol's search modifications allow different crosslinker cleavage stubs for this match's peptides"
        + " (reagent or orientation); all of them are tried.",
    noFallbackCandidate: ref => PREFIX(ref)
        + "no crosslinker search modification of the protocol names this match's reagent,"
        + " so no cleavage stubs could be assigned from the protocol.",
    unidentifiedReagent: ref => PREFIX(ref)
        + "the match's crosslinker modifications name no reagent (e.g. an XLMOD or UNIMOD term),"
        + " so the protocol's crosslinker cleavage stubs could not be assigned.",
    oneSidedAnnotation: ref => PREFIX(ref)
        + "a crosslinked match has a donor/acceptor annotation on only one of its peptides.",
};
