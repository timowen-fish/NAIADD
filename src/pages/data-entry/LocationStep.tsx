import { useState } from "react";
import type { UserProfile } from "../../types/user";
import type { LocationRecord } from "../../types/location";
import type { RecordKind } from "../../types/surveySession";
import ExistingSiteStep from "./ExistingSiteStep";
import LocationStepNew from "./LocationStepNew";
import "../../styles/LocationStep.css";

type View = "menu" | "existing" | "new";
type Props = {
  profile: UserProfile;
  savedLocation?: LocationRecord | null;
  recordKind: RecordKind;
  hasWork: boolean;
  correctionLocked: boolean;
  onLocationSaved: (location: LocationRecord, kind: RecordKind) => Promise<void>;
};

export default function LocationStep({
  profile, savedLocation = null, recordKind, hasWork, correctionLocked, onLocationSaved,
}: Props) {
  const [kind, setKind] = useState<RecordKind>(recordKind);
  const [view, setView] = useState<View>(() => savedLocation?.EntryMode ?? "menu");

  function select(nextKind: RecordKind, nextView: View) {
    if (correctionLocked && nextKind !== recordKind) return;
    if (nextKind !== recordKind && hasWork &&
      !window.confirm("Start a separate " + (nextKind === "release" ? "release" : "survey") +
        " draft? Your current draft will remain available in My Working Data.")) return;
    setKind(nextKind);
    setView(nextView);
  }
  const [continuing, setContinuing] = useState(false);
  const [saveError, setSaveError] = useState("");
  function handleLocationSaved(location: LocationRecord) { return onLocationSaved(location, kind); }
  async function continueSavedLocation(location: LocationRecord) {
    if (continuing) return;
    setContinuing(true);
    setSaveError("");
    try { await onLocationSaved(location, recordKind); }
    catch (error) {
      setSaveError(error instanceof Error ? error.message : "Unable to save this location locally.");
    } finally { setContinuing(false); }
  }
  const currentLocation = kind === recordKind ? savedLocation : null;
  if (view !== "menu") {
    return (
      <div>
        <div className={`location-kind-banner ${kind === "release" ? "release" : ""}`}>
          {kind === "release" ? "Release Data" : "Survey Data"}
        </div>
        {view === "existing" ? (
          <ExistingSiteStep uid={profile.uid} recordKind={kind} onBack={() => setView("menu")}
            savedLocation={currentLocation?.EntryMode === "existing" ? currentLocation : null}
            onLocationSaved={handleLocationSaved} />
        ) : (
          <LocationStepNew profile={profile} recordKind={kind}
            savedLocation={currentLocation?.EntryMode === "new" ? currentLocation : null}
            onBack={() => setView("menu")} onLocationSaved={handleLocationSaved} />
        )}
      </div>
    );
  }

  return (
    <main className="app locationChoicePage">
      <section className="stepHeader">
        <div className="stepIcon" aria-hidden="true">📍</div>
        <div>
          <p className="stepKicker">Data Entry</p>
          <h1>Step 1 — Location</h1>
          <p>Choose the database and an existing or new location.</p>
        </div>
      </section>

      {(["survey","release"] as const).map((type) => {
        const release = type === "release";
        const disabled = correctionLocked && type !== recordKind;
        return (
          <section key={type} className={`location-kind-group ${release ? "release" : ""}`}
            aria-labelledby={`location-kind-${type}`}>
            <header className="location-kind-heading">
              <h2 id={`location-kind-${type}`}>{release ? "Release Data" : "Survey Data"}</h2>
              <p>{release ? "Mussel propagation, stocking and translocation records" : "Field survey and mussel observation records"}</p>
            </header>
            <div className="choiceGrid">
              <button type="button" className="choiceCard existingSiteChoice" disabled={disabled} onClick={() => select(type,"existing")}>
                <div className="choiceCardOverlay">
                  <div className="choiceIcon" aria-hidden="true">⧉</div>
                  <h3>Use Existing {release ? "Release" : "Sampling"} Site</h3>
                  <p>{release ? "Select a known release or NAIADD site." : "Select a sampling site from the site list or map."}</p>
                  <span>Open Existing Site Workflow →</span>
                </div>
              </button>
              <button type="button" className="choiceCard createNewSiteChoice" disabled={disabled} onClick={() => select(type,"new")}>
                <div className="choiceCardOverlay">
                  <div className="choiceIcon" aria-hidden="true">＋</div>
                  <h3>Create New {release ? "Release" : "Sampling"} Site</h3>
                  <p>Create a site using map placement, GPS and location details.</p>
                  <span>Open New Site Workflow →</span>
                </div>
              </button>
            </div>
            {disabled && <p className="location-kind-lock">This returned survey must retain its original database.</p>}
          </section>
        );
      })}
      {savedLocation && (
        <div className="locationSavedBanner">
          <strong>Current {recordKind === "release" ? "release" : "survey"} location:</strong> {savedLocation.SiteName} — {savedLocation.Waterbody}
          <button type="button" disabled={continuing} onClick={() => void continueSavedLocation(savedLocation)}>
            {continuing ? "Saving…" : `Continue to ${recordKind === "release" ? "Release" : "Survey"} Information`}
          </button>
          {saveError && <p role="alert" className="errorBanner">{saveError}</p>}
        </div>
      )}
    </main>
  );
}
