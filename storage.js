const projects = 'projects';
const clips = 'clips';
let database;

function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('vpa-db', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore(projects, { keyPath: 'id' });
        db.createObjectStore(clips, { keyPath: 'id' }).createIndex('projectId', 'projectId');
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          database = undefined;
        };
        resolve(request.result);
      };
    }).catch(error => { database = undefined; throw error; });
  }
  return database;
}

async function transact(stores, mode, operation) {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    let readResult;
    let failure;
    const abort = error => { failure = error; tx.abort(); };
    tx.oncomplete = () => resolve(readResult?.());
    tx.onabort = () => reject(failure || tx.error || new Error('本地存储操作中断'));
    try {
      readResult = operation(tx, abort);
    } catch (error) {
      abort(error);
    }
  });
}

export function getOverview() {
  return transact([projects, clips], 'readonly', tx => {
    const allProjects = tx.objectStore(projects).getAll();
    const clipCursor = tx.objectStore(clips).openCursor();
    const stats = new Map();
    clipCursor.onsuccess = () => {
      const cursor = clipCursor.result;
      if (!cursor) return;
      const { projectId, duration } = cursor.value;
      const summary = stats.get(projectId) || { count: 0, duration: 0 };
      summary.count++;
      summary.duration += Number(duration) || 0;
      stats.set(projectId, summary);
      cursor.continue();
    };
    return () => ({ projects: allProjects.result, stats });
  });
}

export function getProject(id) {
  return transact([projects, clips], 'readonly', tx => {
    const project = tx.objectStore(projects).get(id);
    const recordings = tx.objectStore(clips).index('projectId').getAll(id);
    return () => ({ project: project.result, recordings: recordings.result });
  });
}

function withProject(tx, abort, id, operation) {
  const store = tx.objectStore(projects);
  const request = store.get(id);
  request.onsuccess = () => {
    if (!request.result) {
      abort(new Error('项目已被删除'));
      return;
    }
    try {
      operation(request.result, store);
    } catch (error) {
      abort(error);
    }
  };
}

export function saveProject(project, editing) {
  return transact(projects, 'readwrite', (tx, abort) => {
    if (!editing) {
      tx.objectStore(projects).add(project);
      return;
    }
    withProject(tx, abort, project.id, (_, store) => store.put(project));
  });
}

export function removeProject(id) {
  return transact([projects, clips], 'readwrite', tx => {
    const store = tx.objectStore(clips);
    const cursorRequest = store.index('projectId').openKeyCursor(id);
    tx.objectStore(projects).delete(id);
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      store.delete(cursor.primaryKey);
      cursor.continue();
    };
  });
}

export function saveRecording(recording) {
  return transact([projects, clips], 'readwrite', (tx, abort) => {
    withProject(tx, abort, recording.projectId, (project, projectStore) => {
      tx.objectStore(clips).add(recording);
      projectStore.put({ ...project, updatedAt: Date.now() });
    });
  });
}

export function removeRecordings(projectId, ids) {
  return transact([projects, clips], 'readwrite', (tx, abort) => {
    withProject(tx, abort, projectId, (project, projectStore) => {
      const store = tx.objectStore(clips);
      for (const id of ids) store.delete(id);
      projectStore.put({ ...project, updatedAt: Date.now() });
    });
  });
}

export function getAllData() {
  return transact([projects, clips], 'readonly', tx => {
    const allProjects = tx.objectStore(projects).getAll();
    const allRecordings = tx.objectStore(clips).getAll();
    return () => ({ projects: allProjects.result, recordings: allRecordings.result });
  });
}

export function importBackup(projectList, recordingList) {
  return transact([projects, clips], 'readwrite', tx => {
    const projectStore = tx.objectStore(projects);
    const clipStore = tx.objectStore(clips);
    for (const item of projectList) {
      const check = projectStore.get(item.id);
      check.onsuccess = () => { if (!check.result) projectStore.put(item); };
    }
    for (const item of recordingList) {
      const check = clipStore.get(item.id);
      check.onsuccess = () => { if (!check.result) clipStore.put(item); };
    }
  });
}
