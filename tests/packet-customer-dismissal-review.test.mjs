import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import {savedChargeOutcome,expectedFormType} from "../src/packet-release.js";
import {findCourtProfile} from "../src/court-profiles.js";

const source=fs.readFileSync(new URL("../server.js",import.meta.url),"utf8");
const code=source.slice(source.indexOf("function customerNoFeeFinalReviewAllowed("),source.indexOf("async function approvedPreviewForCase("));
const allowed=vm.runInNewContext(code+"\ncustomerNoFeeFinalReviewAllowed",{findCourtProfile,savedChargeOutcome});
const savedCase={case_state:"OH",county:"Wood",court_type:"court-of-common-pleas",outcome:"convicted",
  metadata:{recordPathCaseReview:{all_charges_confirmed:"yes",proceedings_status:"none"}}};
const dismissed={flags:{recordPathIntake:{final_disposition:"Dismissed",disposition_date:"2020-02-12"}}};
test("Private upload and digital review route from the stored count outcome",()=>{
  assert.equal(expectedFormType(savedCase,[dismissed]),"sealing-dismissal");
  assert.equal(allowed({savedCase,charges:[dismissed]}),true);
  for(const other of [{},{final_disposition:"Convicted"},{final_disposition:"Pending"}]){
    assert.equal(expectedFormType(savedCase,[dismissed,other]),"");
    assert.equal(allowed({savedCase,charges:[dismissed,other]}),false);
  }
});
test("Customer dismissal review requires a verified charge set, disposition date and court",()=>{
  for(const changes of [{county:"Other"},{court_type:"municipal"},{metadata:{}}])
    assert.equal(allowed({savedCase:{...savedCase,...changes},charges:[dismissed]}),false);
  for(const date of ["","2020-02-31","2099-01-01"])
    assert.equal(allowed({savedCase,charges:[{final_disposition:"Dismissed",disposition_date:date}]}),false);
});

test("final-review route recognizes not-guilty findings but keeps no-bill outside the automatic path",()=>{
  assert.equal(allowed({savedCase,charges:[{flags:{recordPathIntake:{final_disposition:"Not Guilty",disposition_date:"2020-02-12"}}}]}),true);
  assert.equal(allowed({savedCase,charges:[{flags:{recordPathIntake:{final_disposition:"No Bill",disposition_date:"2020-02-12"}}}]}),false);
});

test("the exact Wood dismissal customer path offers final preview review without approving other outcomes",()=>{
  const release=source.slice(source.indexOf("async function packetReleaseStatus("),source.indexOf("function previewFailure("));
  assert.match(release,/if\(!review && customerNoFeeFinalReviewAllowed\(facts\)\)/);
  assert.match(release,/deliveryMode==="electronic"/);
  assert.match(release,/approvedPreviewForCase\(userId,caseId\)/);
  assert.match(release,/previewHasConfirmation\(userId,caseId,finalPreview\)/);
  assert.match(release,/applicantFinalReview/);
  assert.doesNotMatch(release,/Electronic filing requires independent approval/);
  assert.match(release,/if\(!runtime\.electronicFilingEnabled\)/);
  assert.match(release,/if\(!runtime\.stripeLiveEnabled\)/);
});
