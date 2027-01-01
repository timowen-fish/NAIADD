import { CircleMarker, MapContainer, TileLayer, Tooltip } from "react-leaflet";
import type { LatLngTuple } from "leaflet";
import "leaflet/dist/leaflet.css";
import { useId, useMemo, useState } from "react";
import type { SurveySession, SpecimenRecord } from "../../types/surveySession";
import type { SurveyInfoRecord, SurveyInfoValue } from "../../types/survey";
import { useEntryReferenceData } from "../../hooks/useEntryReferenceData";
import { getReferenceList } from "../../services/referenceDataService";
import type { ReferenceDataSnapshot } from "../../types/referenceData";
import { ReviewCard, Definition, Metric, formatDate } from "./ReviewStep";
import { SpeciesReferencePicker, MultiReferenceSelect, SingleReferenceSelect } from "../../components/data-entry/ReferenceControls";
import { unionChoices } from "../../services/specimenDetailsModel";
import { releaseSingleChoices } from "../../services/singleReferenceChoiceModel";
import { ACCESS_HOST_SPECIES, ACCESS_RELEASE_PROJECTS, RELEASE_PARTNER_CHOICES, RELEASE_METHOD_CHOICES, RELEASE_CONDITION_CHOICES, ACCESS_RELEASE_COUNTIES, ACCESS_RELEASE_DRAINAGES } from "../../services/accessReleaseLookups";
import {
  HATCHERIES, HATCHERY_LOCATIONS, RELEASE_TYPES, TAG_TYPES, makeReleaseBatch, releaseCount, releaseTotal,
  releaseSpeciesCount, text, validCoordinates, validateReleaseDetails, validateReleaseBatch, validateReleaseDraft,
  RELEASE_EVENT_FIELDS, RELEASE_BATCH_FIELDS,
} from "../../services/releaseEntryModel";
import "../../styles/ReleaseWorkflow.css";

type FieldSpec = { key: string; label?: string; type?: "date"|"number"|"textarea"|"select"|"multi"; options?: readonly string[]; required?: boolean; readOnly?:boolean; custom?:boolean };
const eventFields: FieldSpec[] = [
  {key:"Release Date",type:"date",required:true},
  {key:"Release Crew",required:true},
  {key:"Affiliated Projects"},
  {key:"Partner/Cooperator"},
  {key:"Release Method"},
  {key:"Release Habitat",type:"textarea"},
  {key:"Release Comments",type:"textarea"},
  {key:"Overall Comments",type:"textarea"},
  {key:"Reference Excel File"},
  {key:"Reference Excel File 2"},
  {key:"Reference PDF/Word File"},
];
const batchFields: FieldSpec[] = [
  {key:"Common Name",label:"Common Name (auto-filled)",readOnly:true},
  {key:"BOVA",label:"BOVA code (auto-filled)",readOnly:true},
  {key:"Release Count",type:"number",required:true},
  {key:"Release Type",type:"select",options:RELEASE_TYPES,required:true},
  {key:"Hatchery Name",options:HATCHERIES,required:true},
  {key:"Hatchery Location"},
  {key:"Batch Number",required:true},
  {key:"Release Mussel Condition",label:"Mussel condition",required:true},
  {key:"Release Age",label:"Age / life stage"},
  {key:"Release Average Size (mm)",label:"Average size (mm)"},
  {key:"Partner Mussels (Yes/No?)",label:"Partner mussels",type:"select",options:["Yes","No","Unknown"]},
  {key:"Cooperator Mussels (Yes/No?)",label:"Cooperator mussels",type:"select",options:["Yes","No","Unknown"]},
];
const tagFields: FieldSpec[] = [1,2,3].flatMap(i => [
  {key:`R Tag Type ${i}`,label:`Tag ${i} type`,type:"select" as const,options:TAG_TYPES},
  {key:`R Tag ${i}- Details`,label:`Tag ${i} details / IDs`,type:"textarea" as const},
]);
const broodstockFields: FieldSpec[] = [
  {key:"Broodstock River"},{key:"Broodstock Collection Date",type:"date"},{key:"Broodstock Count",type:"number"},
  {key:"Broodstock Tag Type",type:"select",options:TAG_TYPES},{key:"Broodstock Tag Color/Number"},
  {key:"Broodstock Location"},{key:"Broodstock Drainage"},{key:"Broodstock County"},{key:"Broodstock State"},
  {key:"Broodstock Latitude"},{key:"Broodstock Longitude"},{key:"Broodstock Crew"},
  {key:"Broodstock Collection Method"},{key:"Broodstock Condition"},{key:"Broodstock Habitat",type:"textarea"},
  {key:"Broodstock Holding Structure"},{key:"Broodstock Holding Duration"},
  {key:"Invitro",label:"In vitro",type:"select",options:["Yes","No","Unknown"]},
  {key:"Broodstock Comments",type:"textarea"},
];
const hostFields: FieldSpec[] = [
  {key:"Host Com Name",label:"Host common name",readOnly:true},
  {key:"Host Collection Date",type:"date"},{key:"Host Count",type:"number"},
  {key:"Host Collection Site"},{key:"Host Drainage"},{key:"Host County, State"},
  {key:"Host Latitude"},{key:"Host Longitude"},{key:"Host Collection Crew"},{key:"Host Collection Method"},
  {key:"Host Comments",type:"textarea"},
];

function referenceFields(fields:FieldSpec[], reference:ReferenceDataSnapshot|null):FieldSpec[] {
  const ref=(...keys:string[])=>getReferenceList(reference?.generalLists??{},keys);
  const multi=(field:FieldSpec,options:readonly string[])=>({...field,type:"multi" as const,options,custom:true});
  return fields.map(field=>{
    switch(field.key){
      case "Release Crew":case "Broodstock Crew":case "Host Collection Crew":return multi(field,ref("Collectors","Surveyors"));
      case "Affiliated Projects":return multi(field,unionChoices(ACCESS_RELEASE_PROJECTS,ref("Project","Projects")));
      case "Partner/Cooperator":return multi(field,unionChoices(ref("Partner","Cooperator"),RELEASE_PARTNER_CHOICES));
      case "Release Method":return multi(field,unionChoices(ref("ReleaseMethod"),RELEASE_METHOD_CHOICES));
      case "Broodstock Collection Method":case "Host Collection Method":return multi(field,ref("SamplingMethod","Method"));
      case "Release Habitat":case "Broodstock Habitat":return multi(field,unionChoices(ref("HydrologicFeature"),ref("DominantSubstrate")));
      case "Release Mussel Condition":return {...field,options:unionChoices(ref("ReleaseMusselCondition","Condition"),RELEASE_CONDITION_CHOICES)};
      case "Broodstock River":return {...field,options:ref("Waterbody")};
      case "Broodstock County":return {...field,options:ACCESS_RELEASE_COUNTIES};
      case "Broodstock Drainage":case "Host Drainage":return {...field,options:ACCESS_RELEASE_DRAINAGES};
      default:return field;
    }
  });
}
function Field({ spec, value, change }: { spec:FieldSpec; value:unknown; change:(value:string)=>void }) {
  const id = useId();
  const name = spec.label ?? spec.key;
  const val = text(value);
  return (
    <div className={`release-field ${spec.type === "textarea" ? "wide" : ""}`}>
      <label htmlFor={id}>{name}{spec.required && " *"}</label>
      {spec.type === "multi" ? <MultiReferenceSelect inputId={id} label={name} value={typeof value==="string"?value:val} options={spec.options??[]} onChange={change} allowCustom={spec.custom} required={spec.required}/> :
       spec.type === "textarea" ? <textarea id={id} value={typeof value === "string" ? value : val} rows={3} onChange={e=>change(e.target.value)} /> :
       spec.type === "select" || (!!spec.options?.length && !spec.readOnly) ?
        <SingleReferenceSelect<string> inputId={id} label={name} value={val}
          options={releaseSingleChoices(spec.options??[],val)} onChange={change} required={spec.required}
          searchable={spec.type !== "select" || (spec.options?.length??0)>12}
          onCustomValue={spec.type !== "select" ? change : undefined}/> :
        <input id={id} type={spec.type === "date" ? "date" : spec.type === "number" ? "number" : "text"}
          min={spec.type === "number" ? (spec.key === "Release Count" ? 1 : 0) : undefined} step={spec.type === "number" ? 1 : undefined}
          inputMode={spec.type === "number" ? "numeric" : undefined}
          value={typeof value === "string" ? value : val} onChange={e=>change(e.target.value)} required={spec.required}
          placeholder={spec.readOnly ? "Select scientific name first" : undefined} readOnly={spec.readOnly} /> }
    </div>
  );
}
function FieldGrid({fields,values,change}:{fields:FieldSpec[];values:Record<string,unknown>;change:(key:string,value:string)=>void}) {
  return <div className="release-field-grid">{fields.map(spec=><Field key={spec.key} spec={spec} value={values[spec.key]} change={value=>change(spec.key,value)}/>)}</div>;
}
function Header({step,title,children}:{step:string;title:string;children?:React.ReactNode}) {
  return <header className="release-step-header"><span>Release Data · Step {step}</span><h2>{title}</h2>{children && <p>{children}</p>}</header>;
}
function Errors({messages}:{messages:string[]}) {
  return messages.length > 0 ? <div className="release-errors" role="alert"><strong>Review these fields</strong><ul>{messages.map((message,i)=><li key={i}>{message}</li>)}</ul></div> : null;
}
export function ReleaseInformationStep({session,onChange,onBack,onContinue}:{session:SurveySession;onChange:(value:SurveyInfoRecord)=>void;onBack:()=>void;onContinue:()=>void}) {
  const reference=useEntryReferenceData();
  const [checked,setChecked]=useState(false);
  const survey=session.survey ?? {};
  const fields=referenceFields(eventFields,reference);
  const errors=validateReleaseDetails(survey);
  return <div className="release-workflow">
    <Header step="2" title="Release Information">{session.location?.Waterbody} · {session.location?.SiteName}</Header>
    <section className="release-panel">
      <h3>Release event details</h3>
      <p className="release-muted">Information shared by the batches at this location and date.</p>
      <FieldGrid fields={fields} values={survey} change={(key,value)=>onChange({...survey,[key]:value as SurveyInfoValue})}/>
    </section>
    {checked && <Errors messages={errors.map(e=>e.message)}/>}
    <div className="release-actions"><button type="button" onClick={onBack}>← Location</button><button type="button" className="primary" onClick={()=>{setChecked(true);if(!errors.length)onContinue();}}>Continue to Release Batches →</button></div>
  </div>;
}

export function ReleaseBatchesStep({session,onChange,onBack,onContinue}:{session:SurveySession;onChange:(rows:SpecimenRecord[])=>void;onBack:()=>void;onContinue:()=>void}) {
  const reference=useEntryReferenceData();
  const species=reference?.species ?? [];
  const speciesListId=useId();
  const batchSelectorId=useId();
  const hostSpeciesId=useId();
  const rows=session.specimens;
  const [active,setActive]=useState(0);
  const [checked,setChecked]=useState(false);
  const index=Math.min(Math.max(active,0),Math.max(rows.length-1,0));
  const batch=rows[index];
  const issues=useMemo(()=>rows.flatMap((row,i)=>validateReleaseBatch(row,i)),[rows]);
  const total=releaseTotal(rows);
  function edit(patch:SpecimenRecord) {
    onChange(rows.map((row,i)=>i===index?{...row,...patch}:row));
  }
  function add() { onChange([...rows,makeReleaseBatch()]);setActive(rows.length); }
  function remove() {
    if(!window.confirm("Remove this release batch from the draft? Archived copies remain available."))return;
    onChange(rows.filter((_,i)=>i!==index));setActive(Math.max(0,index-1));
  }
  return <div className="release-workflow">
    <Header step="3" title="Release Batches">Enter one record per species, hatchery/batch and release treatment. Split batches when tag details or provenance differ.</Header>
    <section className="release-panel">
      <div className="release-summary">
        <div><span>Batches</span><strong>{rows.length.toLocaleString()}</strong></div>
        <div><span>Mussels released</span><strong>{total.toLocaleString()}</strong></div>
        <div><span>Species</span><strong>{releaseSpeciesCount(rows)}</strong></div>
        <button type="button" className="primary" onClick={add}>＋ Add Release Batch</button>
      </div>
      {rows.length>0 && <div className="release-batch-nav">
        <button type="button" disabled={index===0} onClick={()=>setActive(index-1)}>← Previous</button>
        <div className="release-batch-picker">
          <label htmlFor={batchSelectorId}>Batch</label>
          <SingleReferenceSelect<string> inputId={batchSelectorId} label="Batch" value={String(index)}
            options={rows.map((row,i)=>({value:String(i),label:`${i+1} — ${text(row["Scientific Name"]) || "New batch"}${text(row["Batch Number"]) ? " / "+text(row["Batch Number"]) : ""}`}))}
            onChange={value=>setActive(Number(value))} searchable={rows.length>12}/>
        </div>
        <button type="button" disabled={index===rows.length-1} onClick={()=>setActive(index+1)}>Next →</button>
      </div>}
    </section>
    {!batch ? <section className="release-panel"><p>No release batches yet. Add a batch to enter species, counts and release method.</p></section> :
      <section className="release-panel" key={String(batch.ReleaseBatchID ?? index)}>
        <div className="release-panel-heading"><h3>Batch {index+1} of {rows.length}</h3><button type="button" onClick={remove}>Remove Batch</button></div>
        <div className="release-field wide"><label htmlFor={speciesListId}>Scientific Name *</label>
          <SpeciesReferencePicker inputId={speciesListId} value={text(batch["Scientific Name"])} species={species}
            onSelect={selected=>edit({"Scientific Name":selected?.ScientificName??"","Common Name":selected?.CommonName??"",BOVA:selected?.BOVA??""})}/>
          <p className="release-species-help">Select the scientific name. Common name and BOVA code are automatically populated from the species catalog.</p>
        </div>
        <FieldGrid fields={referenceFields(batchFields,reference)} values={batch} change={(key,value)=>{
          if (key === "Hatchery Name") {
            const previousLocation=HATCHERY_LOCATIONS[text(batch["Hatchery Name"])];
            const known=HATCHERY_LOCATIONS[value];
            edit({[key]:value,...(known?{"Hatchery Location":known}:previousLocation===batch["Hatchery Location"]?{"Hatchery Location":""}:{})});
          } else edit({[key]:value});
        }}/>
        <details className="release-details" open={batch["Release Type"]==="Tagged" || undefined}>
          <summary>Tag Information</summary><FieldGrid fields={tagFields} values={batch} change={(key,value)=>edit({[key]:value})}/>
        </details>
        <details className="release-details"><summary>Batch-specific release details (optional)</summary>
          <p className="release-muted">Leave blank to use the event information from Step 2.</p>
          <FieldGrid fields={referenceFields(eventFields.filter(field=>!["Release Date","Release Crew","Overall Comments"].includes(field.key)),reference)}
            values={batch} change={(key,value)=>edit({[key]:value})}/>
        </details>
        <details className="release-details"><summary>Broodstock Information (optional)</summary><FieldGrid fields={referenceFields(broodstockFields,reference)} values={batch} change={(key,value)=>edit({[key]:value})}/></details>
        <details className="release-details"><summary>Host Information (optional)</summary>
          <div className="release-field wide release-host-picker"><label htmlFor={hostSpeciesId}>Host scientific name</label>
            <SpeciesReferencePicker inputId={hostSpeciesId} label="Host scientific name" value={text(batch["Host Sci Name"])} species={ACCESS_HOST_SPECIES}
              onSelect={selected=>edit({"Host Sci Name":selected?.ScientificName??"","Host Com Name":selected?.CommonName??""})}/>
          </div><FieldGrid fields={referenceFields(hostFields,reference)} values={batch} change={(key,value)=>edit({[key]:value})}/></details>
        {checked && <Errors messages={validateReleaseBatch(batch,index).map(issue=>issue.message)}/>}
      </section>}
    {checked && (issues.length>0 || !rows.length || !Number.isSafeInteger(total)) &&
      <Errors messages={!rows.length?["Add at least one release batch."]:!Number.isSafeInteger(total)?["Release count total is too large."]:issues.map(issue=>issue.message)}/>}
    <div className="release-actions"><button type="button" onClick={onBack}>← Release Information</button><button type="button" className="primary" onClick={()=>{setChecked(true);if(rows.length && !issues.length && Number.isSafeInteger(total)) onContinue(); else if(issues[0]?.field) setActive(Number(issues[0].field.split(".")[1])||0);}}>Continue to Review →</button></div>
  </div>;
}
function ReviewValues({values,fields}:{values:Record<string,unknown>;fields:readonly string[]}) {
  return <div className="releaseReviewDefinitions">{fields.filter(key=>text(values[key])).map(key=>
    <Definition key={key} label={key} value={key.endsWith("Date")?formatDate(values[key]):values[key]}/>)}</div>;
}
function ReleaseLocationMap({location}:{location:SurveySession["location"]}){
  if(!location||!validCoordinates(location.DownstreamLat,location.DownstreamLong))
    return <div className="reviewMapPreview"><strong>Coordinates unavailable</strong></div>;
  const center:LatLngTuple=[Number(location.DownstreamLat),Number(location.DownstreamLong)];
  const upstream:LatLngTuple|null=validCoordinates(location.UpstreamLat,location.UpstreamLong)
    ?[Number(location.UpstreamLat),Number(location.UpstreamLong)]:null;
  const distinct=upstream&&(upstream[0]!==center[0]||upstream[1]!==center[1])?upstream:null;
  return <div className="reviewMapPreview" aria-label="Release location coordinate preview">
    <MapContainer key={[...center,...(distinct??[])].join(",")}
      {...(distinct?{bounds:[center,distinct],boundsOptions:{padding:[24,24] as [number,number],maxZoom:15}}:{center,zoom:15})}
      maxZoom={18} zoomControl={false} dragging={false} scrollWheelZoom={false} doubleClickZoom={false} touchZoom={false} keyboard={false}
      style={{width:"100%",height:230,background:"#111827"}}>
      <TileLayer url="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}" attribution="Imagery © Esri"/>
      <CircleMarker center={center} radius={8} pathOptions={{color:"#fff",fillColor:"#bd74b4",fillOpacity:1,weight:3}}>
        <Tooltip>{distinct?"Downstream release limit":"Release location"}</Tooltip>
      </CircleMarker>
      {distinct&&<CircleMarker center={distinct} radius={7} pathOptions={{color:"#fff",fillColor:"#efb9e4",fillOpacity:1,weight:2}}>
        <Tooltip>Upstream release limit</Tooltip>
      </CircleMarker>}
    </MapContainer>
  </div>;
}
export function ReleaseReviewStep({session,onEditLocation,onEditInfo,onEditBatches,onContinue}:{session:SurveySession;onEditLocation:()=>void;onEditInfo:()=>void;onEditBatches:()=>void;onContinue:()=>void}) {
  const errors=useMemo(()=>validateReleaseDraft(session),[session]);
  const [page,setPage]=useState(0);
  const pageSize=20;
  const count=Math.max(1,Math.ceil(session.specimens.length/pageSize));
  const current=Math.min(page,count-1);
  const location=session.location;
  const survey=session.survey??{};
  const locationComplete=!!location&&!errors.some(error=>error.field?.startsWith("location"));
  const infoComplete=!!session.survey&&!errors.some(error=>error.field?.startsWith("survey"));
  const batchesComplete=session.specimens.length>0&&!errors.some(error=>error.field?.startsWith("specimens"));
  const speciesTotals=useMemo(()=>{
    const totals=new Map<string,number>();
    for(const batch of session.specimens){
      const name=text(batch["Scientific Name"]);
      if(name)totals.set(name,(totals.get(name)??0)+(releaseCount(batch["Release Count"])??0));
    }
    return [...totals.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0]));
  },[session.specimens]);
  const coordinate=(value:unknown)=>text(value)&&Number.isFinite(Number(value))?Number(value).toFixed(6):null;
  function editForField(field:string|undefined){
    if(field?.startsWith("location"))return onEditLocation;
    if(field?.startsWith("survey"))return onEditInfo;
    if(field?.startsWith("specimens"))return onEditBatches;
    return undefined;
  }
  const checks=[
    {complete:locationComplete,label:"Release location",edit:onEditLocation},
    {complete:infoComplete,label:"Release information",edit:onEditInfo},
    {complete:batchesComplete,label:"Release batches",edit:onEditBatches},
  ];
  return <main className="reviewStep releaseReviewStep">
    <section className="reviewProgressCard">
      <div><p className="reviewKicker">Release Data · Review</p>
        <h2>{errors.length?"Release needs attention":"Ready for final review"}</h2>
        <p>Confirm the release location, event details and biological batches before saving.</p>
      </div>
      <div className="reviewProgressChecks">
        <span className={locationComplete?"complete":"incomplete"}>Location</span>
        <span className={infoComplete?"complete":"incomplete"}>Release Info</span>
        <span className={batchesComplete?"complete":"incomplete"}>Batches</span>
      </div>
    </section>
    <div className="reviewCardGrid">
      <ReviewCard title="Release Location" icon="⌖" onEdit={onEditLocation}>
        <Definition label="Waterbody" value={location?.Waterbody}/>
        <Definition label="Site Name" value={location?.SiteName}/>
        <Definition label="Site ID" value={location?.SiteID} mono/>
        <div className="reviewCoordinateGrid">
          <Definition label="Downstream latitude" value={coordinate(location?.DownstreamLat)}/>
          <Definition label="Downstream longitude" value={coordinate(location?.DownstreamLong)}/>
          {validCoordinates(location?.UpstreamLat,location?.UpstreamLong)&&<>
            <Definition label="Upstream latitude" value={coordinate(location?.UpstreamLat)}/>
            <Definition label="Upstream longitude" value={coordinate(location?.UpstreamLong)}/>
          </>}
        </div>
        <ReviewValues values={location?{...location}:{}} fields={["County","State","RiverBasin"]}/>
        <ReleaseLocationMap location={location}/>
      </ReviewCard>
      <ReviewCard title="Release Information" icon="▤" onEdit={onEditInfo}>
        <Definition label="Release Date" value={formatDate(survey["Release Date"])}/>
        <Definition label="Release Crew" value={survey["Release Crew"]}/>
        <Definition label="Affiliated Projects" value={survey["Affiliated Projects"]}/>
        <Definition label="Partner/Cooperator" value={survey["Partner/Cooperator"]}/>
        <Definition label="Release Method" value={survey["Release Method"]}/>
        <Definition label="Release Habitat" value={survey["Release Habitat"]}/>
        <ReviewValues values={survey} fields={RELEASE_EVENT_FIELDS.filter(key=>!["Release Date","Release Crew","Affiliated Projects","Partner/Cooperator","Release Method","Release Habitat"].includes(key))}/>
      </ReviewCard>
      <ReviewCard title="Release Batch Summary" icon="◇" onEdit={onEditBatches} wide>
        <div className="reviewMetricGrid releaseReviewMetrics">
          <Metric label="Release batches" value={session.specimens.length.toLocaleString()}/>
          <Metric label="Mussels released" value={releaseTotal(session.specimens).toLocaleString()}/>
          <Metric label="Species" value={releaseSpeciesCount(session.specimens).toLocaleString()}/>
        </div>
        <div className="reviewSpeciesSummary">
          <h3>Quantity by Species</h3>
          {speciesTotals.length?<div className="reviewSpeciesRows">{speciesTotals.map(([name,quantity])=>
            <div key={name}><span><em>{name}</em></span><strong>{quantity.toLocaleString()}</strong></div>)}</div>:<p>No release batches have been entered.</p>}
        </div>
        {session.specimens.length>0&&<div className="reviewSpeciesSummary">
          <h3>Batch details ({session.specimens.length.toLocaleString()})</h3>
          <div className="releaseReviewBatches">{session.specimens.slice(current*pageSize,(current+1)*pageSize).map((batch,i)=>
            <details key={String(batch.ReleaseBatchID??"batch")+"-"+(current*pageSize+i)} className="review-specimen-details releaseReviewBatch">
              <summary><span><em>{text(batch["Scientific Name"])||"Incomplete batch"}</em>
                <small>Batch {current*pageSize+i+1}{text(batch["Batch Number"])?" · "+text(batch["Batch Number"]):""} · {text(batch["Release Type"])||"No type"}</small></span>
                <strong>{(releaseCount(batch["Release Count"])??0).toLocaleString()}</strong></summary>
              <ReviewValues values={batch} fields={RELEASE_BATCH_FIELDS}/>
            </details>)}</div>
          {count>1&&<div className="review-detail-pager releaseReviewPager">
            <button type="button" disabled={current===0} onClick={()=>setPage(current-1)}>Previous</button>
            <span>Page {current+1} of {count}</span>
            <button type="button" disabled={current+1>=count} onClick={()=>setPage(current+1)}>Next</button>
          </div>}
        </div>}
      </ReviewCard>
      <section className="reviewValidationCard releaseReviewValidation">
        <div className="reviewCardHeader"><div className="reviewCardTitle"><span>!</span><h2>Validation</h2></div></div>
        <div className="reviewValidationList">
          {checks.filter(check=>check.complete).map(check=><button key={check.label} type="button" className="complete" onClick={check.edit}>
            <span>✓</span><strong>{check.label} complete</strong><small>Edit →</small></button>)}
          {errors.map((error,index)=>{
            const edit=editForField(error.field);
            return <button key={error.code+"-"+index} type="button" className="error" disabled={!edit} onClick={edit}>
              <span>×</span><strong>{error.message}</strong>{edit&&<small>Edit →</small>}</button>;
          })}
        </div>
      </section>
    </div>
    <footer className="reviewFooter">
      <div><strong>{errors.length?"Required information is missing":"Review complete"}</strong>
        <span>{errors.length?"Resolve incomplete fields, or continue to save the draft locally.":"Release records are delivered to the Release Database DBA queue."}</span></div>
      <button type="button" onClick={onContinue}>{errors.length?"Continue to Save Draft →":"Continue to Submit →"}</button>
    </footer>
  </main>;
}
