import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {createStreamBackup,withOpenedPackage} from './stream-package.js';
import {restoreSnapshot,verifyRestored} from './restore.js';
import {planDshPreparation,prepareDshNative,checkDshPrepared} from './dsh-prepare.js';
import {MAX_OUTPUT,readProjectText} from './dsh-project-files.cjs';

export async function repackProjectProbe({runtime,temporary,project,home,input,output,inputSha256,artifact,reading}){
  const archive=path.join(temporary,'project-task.awbackup'),restored=path.join(temporary,'project-task-restored');
  const password=randomBytes(32).toString('base64url');
  const {snapshot}=await createStreamBackup({project,dshHome:home,dshVersion:runtime.version,output:archive,quiescent:true},password);
  return withOpenedPackage(archive,password,async prepared=>{
    await restoreSnapshot(prepared.snapshot,restored,{apply:true,writeEntry:prepared.writeEntry});
    await verifyRestored(prepared.snapshot,restored);
    const restoredInput=await readProjectText(path.join(restored,'project'),input);
    const restoredOutput=await readProjectText(path.join(restored,'project'),output,MAX_OUTPUT);
    if(restoredInput.sha256!==inputSha256||restoredOutput.sha256!==artifact.sha256||restoredOutput.bytes!==artifact.bytes)throw new Error('项目任务重新备份后文件不一致');
    const options={restored,target:path.join(temporary,'repacked-candidate'),install:runtime.root};
    const plan=await planDshPreparation(prepared,options);
    await prepareDshNative(prepared,{...options,apply:true,expectedPlan:plan.planToken});
    const checked=await checkDshPrepared({home:options.target,install:runtime.root});
    for(const key of ['sessions','events','userMessages','assistantMessages','fileReferences','imageReferences'])if(checked[key]!==reading[key])throw new Error('项目任务重新备份后原生会话数量不一致');
    await verifyRestored(prepared.snapshot,restored);
    return {status:'project-and-session-roundtrip-passed',snapshotId:snapshot.id,files:snapshot.entries.filter(entry=>entry.kind==='file').length,
      inputSha256:restoredInput.sha256,artifactSha256:restoredOutput.sha256,artifactBytes:restoredOutput.bytes,
      nativeReadingStatus:checked.status,events:checked.events};
  });
}
