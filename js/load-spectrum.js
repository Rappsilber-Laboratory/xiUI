import * as _ from "underscore";
import {showMessage} from "./ui-utils/message-popup";
import {DEFAULT_LOSSES, lossObjects} from "./clms-model/mzidentml-metadata/spectrum-identification-protocol";
import {addStubs, cvValues, protocolFallback, protocolHasStubs, readableStubs, referencedStubs, stubKey, stubMessages} from "./stub-fallback";

/**
 * Protocols whose ion series / neutral loss warnings have already been shown (once per protocol per page)
 * @type {WeakSet<Object>}
 */
const fragmentationWarningsShown = new WeakSet();

/**
 * Uploads for which the "no protocol, so default ion series / losses" warning has been shown
 * @type {Set<*>}
 */
const noProtocolWarningShown = new Set();

/**
 * Show, once per protocol, any problems reading the ion series / neutral losses used to annotate this match.
 * @param {SpectrumMatch} match - The spectrum match being annotated
 * @returns {void}
 */
function showFragmentationWarnings(match) {
    const sip = match.spectrumIdentificationProtocol;
    if (!sip) {
        if (!noProtocolWarningShown.has(match.uploadId)) {
            noProtocolWarningShown.add(match.uploadId);
            console.warn("No spectrum identification protocol for upload " + match.uploadId + ", using b and y ions and H2O and NH3 losses");
            showMessage("Spectrum annotation: no search protocol for this match, so b and y ions and H2O and NH3 losses are used.", "warning");
        }
        return;
    }
    const warnings = sip.fragmentationWarnings;
    if (!warnings || warnings.length === 0 || fragmentationWarningsShown.has(sip)) { // xi2 SIPs have no fragmentationWarnings
        return;
    }
    fragmentationWarningsShown.add(sip);
    console.warn("Spectrum identification protocol " + sip.spectrumIdentificationProtocolRef + ":", warnings);
    showMessage("Spectrum annotation (protocol " + _.escape(String(sip.spectrumIdentificationProtocolRef)) + "): "
        + warnings.map(w => _.escape(w)).join("; ") + ".", "warning");
}

/**
 * Message types already shown, per protocol (each at most once per protocol per page)
 * @type {WeakMap<Object, Set<string>>}
 */
const stubMessagesShown = new WeakMap();

// fallback outcomes meaning that a crosslinker modification without its own stubs or reference got none
const FAILED = ["unidentifiedReagent", "noFallbackCandidate"];

/**
 * Crosslinker cleavage stubs for an mzIdentML match. A crosslinker modification of a peptide that
 * records its own stubs (MS:1003390) uses those. Otherwise it names its protocol's search
 * modification(s) (MS:1003393), which list the stubs (MS:1003390). Otherwise (neither) the
 * protocol-level fallback applies (see protocolFallback); a peptide with no stubs of its own or by
 * reference whose stubs come from the fallback gets all the match's stubs. A looplink peptide gets the
 * stubs of both of its crosslinker modifications. Where sources disagree, all of their stubs are used.
 * Stubs are kept as recorded, in order, without exact duplicates; only stubs the annotator cannot read
 * are dropped, and nothing is added.
 * @param {SpectrumMatch} match - The spectrum match
 * @returns {{stubs1: Array<string>, stubs2: Array<string>, unresolved: boolean}} unresolved is true
 *  if a crosslinker modification without its own stubs could not be matched to a search modification
 *  (or, without a reference, the protocol-level fallback could not identify its reagent and the match
 *  has no other stubs)
 */
export function crosslinkerStubs(match) {
    const {stubs1, stubs2, unresolved} = resolveStubs(match);
    return {stubs1, stubs2, unresolved};
}

/**
 * The formatting warnings (plain text) for a match's crosslinker cleavage stubs, at most one per type
 * @param {SpectrumMatch} match - The spectrum match
 * @returns {Array<{code: string, text: string}>}
 */
export const crosslinkerStubMessages = match => resolveStubs(match).messages;

/**
 * See crosslinkerStubs
 * @param {SpectrumMatch} match - The spectrum match
 * @returns {{stubs1: Array<string>, stubs2: Array<string>, unresolved: boolean, messages: Array<{code: string, text: string}>}}
 */
function resolveStubs(match) {
    const sip = match.spectrumIdentificationProtocol;
    const searchModifications = (sip && sip.searchModifications) || [];
    const notes = []; // [message type, ...arguments]
    let unresolved = false;
    const fallback = protocolFallback(match, searchModifications);
    const peptides = [match.matchedPeptides[0], match.matchedPeptides[1]];
    // explicit: stubs from the peptide's own MS:1003390 or its reference(s); fallback: a modification had neither
    const sides = peptides.map(peptide => {
        const side = {stubs: [], explicit: false, fallback: false};
        for (const mod of peptide ? peptide.crosslinkerModifications : []) {
            const own = readableStubs(mod.stubDefinitions, "a peptide", notes);
            const refs = cvValues(mod.searchModificationRef).filter(v => typeof v === "string" || typeof v === "number").map(String);
            if (own.length) {
                side.explicit = true;
                addStubs(side.stubs, own);
            } else if (refs.length) {
                const referenced = referencedStubs(searchModifications, refs);
                side.explicit = side.explicit || referenced.stubs.length > 0;
                unresolved = unresolved || !sip || referenced.notes.some(n => n[0] === "brokenReference");
                notes.push(...referenced.notes);
                addStubs(side.stubs, referenced.stubs);
            } else {
                side.fallback = true;
                addStubs(side.stubs, fallback.stubs);
            }
        }
        return side;
    });
    if (peptides[1]) {
        const annotated = peptides.filter(p => p.crosslinkerModifications.length).length;
        const mass = Number(match.crosslinkerModMass());
        if (annotated === 0 && Number.isFinite(mass) && mass !== 0) { // else non-covalent / co-isolated: nothing
            if (fallback.reagents > 1) {
                notes.push(["noDonorAcceptor"]);
            } else {
                if (fallback.stubs.length) {
                    notes.push(["noDonorAcceptorProtocolStubs"]);
                }
                notes.push(...fallback.notes);
                sides.forEach(side => {
                    side.fallback = true;
                    addStubs(side.stubs, fallback.stubs);
                });
            }
        } else if (annotated === 1) {
            notes.push(["oneSidedAnnotation"]);
        }
    }
    if (sides.some(s => s.fallback)) {
        // a failed fallback is silent (and nothing is missing) when the match has stubs from elsewhere: one-sided
        const oneSided = sides.some(s => s.explicit && s.stubs.length);
        notes.push(...fallback.notes.filter(n => !(oneSided && FAILED.includes(n[0]))));
        unresolved = unresolved || (!oneSided && (!sip || fallback.notes.some(n => FAILED.includes(n[0]))));
    }
    // a peptide whose stubs come only from the fallback is searched with all the match's stubs
    const catalogue = [];
    sides.forEach(s => addStubs(catalogue, s.stubs));
    sides.filter(s => s.fallback && !s.explicit).forEach(s => {
        s.stubs = catalogue.slice();
    });
    // a label names one stub of the crosslinker: check across both peptides
    const byLabel = new Map(); // label -> (key -> first text)
    for (const stub of catalogue) {
        const texts = byLabel.get(stub.split(":")[0]) || new Map();
        byLabel.set(stub.split(":")[0], texts.set(stubKey(stub), texts.get(stubKey(stub)) || stub));
    }
    for (const [label, texts] of byLabel) {
        if (texts.size > 1) {
            notes.push(["conflictingDefinition", label, Array.from(texts.values())]);
        }
    }
    // missing protocol stubs matter only if the protocol has some; a one-sided annotation only if stubs are in play
    const quiet = protocolHasStubs(searchModifications) ? [] : ["brokenReference", "noDonorAcceptor", ...FAILED]
        .concat(catalogue.length ? [] : ["oneSidedAnnotation"]);
    const messages = [];
    for (const [code, ...args] of sip ? notes : []) {
        if (!quiet.includes(code) && !messages.some(m => m.code === code)) {
            messages.push({code, text: stubMessages[code](sip.spectrumIdentificationProtocolRef, ...args)});
        }
    }
    return {stubs1: sides[0].stubs, stubs2: sides[1].stubs, unresolved, messages};
}

/**
 * Show the crosslinker cleavage stub formatting warnings for this match, each type at most once per
 * protocol per page
 * @param {SpectrumMatch} match - The spectrum match being annotated
 * @returns {void}
 */
function showStubWarnings(match) {
    const sip = match.spectrumIdentificationProtocol;
    if (!sip) {
        return;
    }
    if (!stubMessagesShown.has(sip)) {
        stubMessagesShown.set(sip, new Set());
    }
    const shown = stubMessagesShown.get(sip);
    const messages = crosslinkerStubMessages(match).filter(m => !shown.has(m.code));
    if (messages.length) {
        messages.forEach(m => shown.add(m.code));
        console.warn(messages.map(m => m.text).join("\n"));
        showMessage(messages.map(m => _.escape(m.text)).join("<br>"), "warning");
    }
}

/**
 * The modification names to send to the annotator for an mzIdentML match. Each modification
 * is named by its CV name (Peptide modification name), but different modifications can share
 * one: e.g. "Xlink:DSSO" is given to every DSSO stub and monolink, which differ in mass. The
 * annotator gets one mass per name, so a name that has several masses in the request (in
 * either peptide) gets its mass appended, one name per mass ("-" is written as "minus": in a
 * name, the annotator reads "-" as marking a terminal modification). A name with one mass
 * is used as it is.
 * @param {Array<Peptide>} peptides - The match's peptides
 * @returns {{nameOf: function(Object): string, modifications: Array<{name: string, mass: number}>}}
 *  nameOf gives the annotator name of a (non-crosslinker) modification of one of the peptides;
 *  modifications lists each annotator name once, with its mass, in order of first occurrence
 */
export function annotatorModifications(peptides) {
    const massesByName = new Map();
    for (const peptide of peptides) {
        for (const mod of peptide.modifications) {
            if (mod.isCrosslinker) {
                continue;
            }
            if (!massesByName.has(mod.name)) {
                massesByName.set(mod.name, []);
            }
            const masses = massesByName.get(mod.name);
            if (!masses.includes(mod.mass)) {
                masses.push(mod.mass);
            }
        }
    }
    // names used as they are, so that a name with a mass appended can't be the same as one
    const used = new Set();
    for (const [name, masses] of massesByName) {
        if (masses.length === 1) {
            used.add(name);
        }
    }
    const annotatorNames = new Map(); // name -> mass -> annotator name
    const modifications = [];
    for (const [name, masses] of massesByName) {
        const byMass = new Map();
        for (const mass of masses) {
            let annotatorName = name;
            if (masses.length > 1) {
                const withMass = name + "_" + String(mass).replace(/-/g, "minus");
                annotatorName = withMass;
                for (let n = 2; used.has(annotatorName); n++) {
                    annotatorName = withMass + "_" + n;
                }
            }
            used.add(annotatorName);
            byMass.set(mass, annotatorName);
            modifications.push({name: annotatorName, mass});
        }
        annotatorNames.set(name, byMass);
    }
    const nameOf = mod => annotatorNames.get(mod.name).get(mod.mass);
    return {nameOf, modifications};
}

/**
 * Load spectrum data from PRIDE for a given spectrum match
 * @param {SpectrumMatch} match - The spectrum match to load spectrum data for
 * @returns {void}
 */
export const loadSpectrum = function (match) {
    const json_request = buildAnnotationRequest(match);
    // no peak list was uploaded for this match (e.g. CSV without peak lists): nothing to load
    if (json_request === null) {
        return;
    }
    if (json_request.annotation.config === undefined) { // mzIdentML style: ion series / losses come from the SIP
        showFragmentationWarnings(match);
        showStubWarnings(match);
    }

    this.get("xispec_wrapper").loadSpectrum(
        {id: match.spectrumId, sd_ref: match.spectraDataId, upload_id: match.uploadId},
        json_request);
};

/**
 * Build the annotation request body that loadSpectrum POSTs (via the API, which
 * injects the peaks) to the annotator. Pure apart from the alert() on a missing
 * modification mass; exported so the request shape can be tested.
 * @param {SpectrumMatch} match - The spectrum match to annotate
 * @returns {Object|null} The annotation request, or null if the match has no peak list
 */
export function buildAnnotationRequest (match) {
    // no peak list was uploaded for this match (e.g. CSV without peak lists): nothing to load
    if (match.spectraDataId === null || match.spectraDataId === undefined) {
        return null;
    }
    const formatted_data = {};
    const pep0 = match.matchedPeptides[0];
    const pep1 = match.matchedPeptides[1];

    // Fields common to both data sources.
    formatted_data.linkPos1 = match.linkPos1 - 1;
    if (pep1) {
        formatted_data.linkPos2 = match.linkPos2 - 1;
    }
    formatted_data.precursorCharge = match.precursorCharge;
    formatted_data.precursorMZ = match.precursorMZ;
    formatted_data.requestID = match.id;
    formatted_data.peakList = [];

    // The xi2 SIP surfaces the raw search config; the mzIdentML SIP does not.
    // Its presence selects the request style.
    const sip = match.spectrumIdentificationProtocol;
    const xi2Config = sip ? sip.searchConfig : undefined;

    if (xi2Config) {
        // xi2 style: pass base sequence + modification indexes + the search config,
        // and let the xi2 annotator resolve modification masses / stubs from the
        // config (some config mods carry only a composition, no mass - by design).
        // sequence1/2 are still required by convert_to_json_request (arrayifyPeptide).
        formatted_data.sequence1 = pep0.seq_mods;
        formatted_data.base_sequence1 = pep0.sequence;
        formatted_data.mod_pos1 = pep0.mod_pos;
        formatted_data.mod_ids1 = pep0.mod_acc;
        if (pep1) {
            formatted_data.sequence2 = pep1.seq_mods;
            formatted_data.base_sequence2 = pep1.sequence;
            formatted_data.mod_pos2 = pep1.mod_pos;
            formatted_data.mod_ids2 = pep1.mod_acc;
        }
        // Clone so downstream mutation (e.g. the spectrum controls form) can't
        // corrupt the config shared by the SIP.
        formatted_data.config = JSON.parse(JSON.stringify(xi2Config));
        // TODO(verify at runtime): crosslinkerID indexes config.crosslinker[]; without
        // it convert_to_json_request empties config.crosslinker. Assumes a single
        // crosslinker (index 0). Also confirm mod_pos convention (annotator may want
        // 0-based with -1=Nterm / 32767=Cterm rather than the 1-based API positions).
        if (xi2Config.crosslinker && xi2Config.crosslinker.length) {
            formatted_data.crosslinkerID = 0;
        }
    } else {
        // mzIdentML style: peptides self-describe their mods via CV objects.
        const annotatorMods = annotatorModifications(pep1 ? [pep0, pep1] : [pep0]);
        formatted_data.sequence1 = pep0.modifiedSequence(annotatorMods.nameOf);
        if (pep1) {
            formatted_data.sequence2 = pep1.modifiedSequence(annotatorMods.nameOf);
        }
        const stubs = crosslinkerStubs(match);
        formatted_data.stubs1 = stubs.stubs1;
        formatted_data.stubs2 = stubs.stubs2;
        formatted_data.crossLinkerModMass = match.crosslinkerModMass();

        const modifications = [];
        for (const {name, mass} of annotatorMods.modifications) {
            modifications.push({id: "(" + name + ")", mass, aminoAcids: ["*"]});
            if (mass === undefined || mass === null) {
                alert("Failed: modification mass is undefined");
            }
        }
        formatted_data.modifications = modifications;
        formatted_data.fragmentTolerance = match.fragmentTolerance();

        const ions = match.ionTypes();
        formatted_data.ionTypes = ions.map(function (ion) {
            return ion.type.replace("Ion", "");
        }).join(";");
        // neutral losses from the protocol (H2O and NH3 if it names none, as the annotator would do itself)
        formatted_data.losses = sip ? sip.losses() : lossObjects(DEFAULT_LOSSES);
    }

    return convert_to_json_request(formatted_data);
}

export function arrayifyPeptide (seq_mods) {
    let peptide = {};
    peptide.sequence = [];

    const seq_AAonly = seq_mods.replace(/[^A-Z]/g, "");
    let seq_length = seq_AAonly.length;

    for (let i = 0; i < seq_length; i++) {
        peptide.sequence[i] = {"aminoAcid": seq_AAonly[i], "Modification": ""};
    }

    const re = /[^A-Z]+/g;
    let offset = 1;
    let result;
    while (result = re.exec(seq_mods)) {
        const seqIndex = Math.max(0, result.index - offset);
        peptide.sequence[seqIndex]["Modification"] = result[0];
        offset += result[0].length;
    }
    return peptide;
}

export function convert_to_json_request(data) {

    //if (!this.sanityChecks(data)) return false;

    // defaults
    if (data.ionTypes === undefined) {
        data.ionTypes = "peptide;b;y";
    }
    if (data.crossLinkerModMass === undefined) {
        data.crossLinkerModMass = 0;
    }
    if (data.modifications === undefined) {
        data.modifications = [];
    }
    if (data.fragmentTolerance === undefined) {
        data.fragmentTolerance = {"tolerance": "10.0", "unit": "ppm"};
    }
    if (data.requestID === undefined) {
        data.requestID = -1;
    }
    // if (data.crosslinkerID === undefined) {
    //     data.crosslinkerID = -1;
    // }

    let annotationRequest = {};
    let peptides = [];
    let linkSites = [];
    // xi1annotator style modified peptides
    peptides[0] = arrayifyPeptide(data.sequence1);
    if (data.sequence2 !== undefined) {
        peptides[1] = arrayifyPeptide(data.sequence2);
        linkSites[1] = {"id": 0, "peptideId": 1, "linkSite": data.linkPos2};
    }
    // xi2annotator style modified peptides
    if (data.base_sequence1 !== undefined){
        peptides[0]["base_sequence"] = data.base_sequence1;
    }
    if (data.base_sequence2 !== undefined){
        peptides[1]["base_sequence"] = data.base_sequence2;
    }
    if (data.mod_pos1 !== undefined) {
        peptides[0]["modification_positions"] = data.mod_pos1;
    }
    if (data.mod_pos2 !== undefined) {
        peptides[1]["modification_positions"] = data.mod_pos2;
    }
    if (data.mod_ids1 !== undefined) {
        peptides[0]["modification_ids"] = data.mod_ids1;
    }
    if (data.mod_ids2 !== undefined) {
        peptides[1]["modification_ids"] = data.mod_ids2;
    }

    if (data.linkPos1 !== undefined) {
        linkSites[0] = {"id": 0, "peptideId": 0, "linkSite": data.linkPos1};
    }

    let peaks = [];
    for (let i = 0; i < data.peakList.length; i++) {
        peaks.push(
            {"intensity": data.peakList[i][1], "mz": data.peakList[i][0]}
        );
    }

    annotationRequest.Peptides = peptides;
    annotationRequest.LinkSite = linkSites;
    annotationRequest.peaks = peaks;
    annotationRequest.annotation = {};
    annotationRequest.annotation.requestID = data.requestID.toString();
    annotationRequest.annotation.crosslinkerID = data.crosslinkerID;
    annotationRequest.annotation.precursorCharge = +data.precursorCharge;
    annotationRequest.annotation.modifications = data.modifications;
    annotationRequest.annotation.precursorMZ = +data.precursorMZ;
    annotationRequest.annotation.returnModSyntax = "Xmod";
    annotationRequest.annotation.crosslinker = {};
    annotationRequest.annotation.crosslinker.stubs1 = data.stubs1 || []; //['A:82.041864:S']; // crosslink acceptor stubs
    annotationRequest.annotation.crosslinker.stubs2 = data.stubs2 || []; //['S:0.0:A']; // crosslink donor stubs


    // check if it's xi1 or xi2 style annotation
    if(data.config !== undefined){
        annotationRequest.annotation.config = data.config;
        if (annotationRequest.annotation.crosslinkerID === undefined){
            annotationRequest.annotation.config.crosslinker = [];
        }
    } else {

        let ionTypes = data.ionTypes.split(";");
        //remove empty strings from list
        ionTypes = ionTypes.filter(Boolean);
        let ions = [];
        for (let it = 0; it < ionTypes.length; it++) {
            let ionType = ionTypes[it];
            ions.push({"type": (ionType.charAt(0).toUpperCase() + ionType.slice(1) + "Ion")});
        }
        annotationRequest.annotation.fragmentTolerance = data.fragmentTolerance;
        annotationRequest.annotation.ions = ions;
        annotationRequest.annotation.crosslinker.modMass = data.crossLinkerModMass;
        annotationRequest.annotation.losses = data.losses;
    }

    console.log("request", annotationRequest);
    return annotationRequest;
}
