// ---------------------------------------------------------------
// Este mesmo arquivo roda em dois contextos:
//  1) como Service Worker (não existe "document"): só trata o clique
//     na notificação. No Android o Chrome EXIGE um Service Worker para
//     exibir notificações (new Notification() dá "Illegal constructor").
//  2) como script da página: o app em si.
// ---------------------------------------------------------------
if (typeof document === "undefined") {
  self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
  self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if ("focus" in client) return client.focus();
      }
      return self.clients.openWindow("./");
    })());
  });
} else {

const STORAGE_KEY = "taskflow-tasks";

const taskForm = document.querySelector("#task-form");
const taskNameInput = document.querySelector("#task-name");
const taskDescriptionInput = document.querySelector("#task-description");
const taskReminderInput = document.querySelector("#task-reminder");
const taskFilesInput = document.querySelector("#task-files");
const taskList = document.querySelector("#task-list");
const taskCount = document.querySelector("#task-count");
const emptyState = document.querySelector("#empty-state");
const statusMessage = document.querySelector("#status-message");
const progressLabel = document.querySelector("#progress-label");
const progressBar = document.querySelector("#progress-bar");
const progressFill = document.querySelector("#progress-fill");
const locationStatus = document.querySelector("#location-status");
const pendingFilesElement = document.querySelector("#pending-files");
const pendingAudioElement = document.querySelector("#pending-audio");
const startRecordingButton = document.querySelector("#start-recording");
const stopRecordingButton = document.querySelector("#stop-recording");

let tasks = loadTasks();
let currentFilter = "all";
let statusTimeout = null;
let reminderCheckRunning = false;
let pendingLocation = null;
let pendingAttachments = [];
let mediaRecorder = null;
let mediaStream = null;
let recordedChunks = [];

function showStatus(message, isError = false, duration = 5000) {
  statusMessage.textContent = message;
  statusMessage.classList.toggle("error", isError);
  window.clearTimeout(statusTimeout);
  if (message) {
    statusTimeout = window.setTimeout(() => {
      statusMessage.textContent = "";
      statusMessage.classList.remove("error");
    }, duration);
  }
}

async function registerNotificationServiceWorker() {
  if (!window.isSecureContext || !("serviceWorker" in navigator)) return null;

  try {
    await navigator.serviceWorker.register("./script.js");
    return await navigator.serviceWorker.ready;
  } catch (error) {
    console.error("Não foi possível registrar o Service Worker.", error);
    return null;
  }
}

const notificationRegistrationPromise = registerNotificationServiceWorker();

async function showSystemNotification(title, options = {}) {
  if (!window.isSecureContext) {
    throw new Error("Notificações exigem uma conexão segura HTTPS.");
  }
  if (!("Notification" in window) || Notification.permission !== "granted") {
    throw new Error("A permissão para notificações não está concedida.");
  }

  const finalOptions = { vibrate: [200, 100, 200], ...options };

  // Caminho principal (obrigatório no Android): via Service Worker.
  const registration = await notificationRegistrationPromise;
  if (registration && "showNotification" in registration) {
    await registration.showNotification(title, finalOptions);
    return;
  }

  // Fallback para desktop. No Android isso lança erro, e quem chamou trata.
  new Notification(title, finalOptions);
}

// Beep curto com Web Audio (não depende de arquivo de áudio).
function playBeep() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const audio = new AudioCtx();
    const oscillator = audio.createOscillator();
    oscillator.frequency.value = 880;
    oscillator.connect(audio.destination);
    oscillator.start();
    oscillator.stop(audio.currentTime + 0.4);
    oscillator.onended = () => audio.close();
  } catch (error) {
    console.error("Não foi possível tocar o som.", error);
  }
}

// Alerta dentro da página: funciona mesmo se a notificação do sistema falhar.
function alertInPage(task) {
  if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
  playBeep();
  showStatus(`Lembrete: ${task.name}`, false, 15000);
}

function loadTasks() {
  try {
    const savedTasks = localStorage.getItem(STORAGE_KEY);
    const parsedTasks = savedTasks ? JSON.parse(savedTasks) : [];
    if (!Array.isArray(parsedTasks)) throw new Error("Os dados salvos não estão no formato esperado.");
    return parsedTasks;
  } catch (error) {
    console.error("Não foi possível carregar as tarefas salvas.", error);
    showStatus("Não foi possível carregar as tarefas salvas neste navegador.", true);
    return [];
  }
}

function saveTasks() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tasks));
    return true;
  } catch (error) {
    console.error("Não foi possível salvar as tarefas.", error);
    showStatus("Não foi possível salvar. Remova alguns anexos ou libere espaço no navegador.", true);
    return false;
  }
}

function fileToAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({
      name: file.name,
      type: file.type || "application/octet-stream",
      size: file.size,
      dataUrl: reader.result
    });
    reader.onerror = () => reject(reader.error || new Error("Falha ao ler o arquivo."));
    reader.readAsDataURL(file);
  });
}

function formatFileSize(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function renderPendingAttachments() {
  pendingFilesElement.replaceChildren();
  pendingAudioElement.replaceChildren();

  pendingAttachments.forEach((attachment) => {
    const item = document.createElement("div");
    item.className = "pending-item";
    item.textContent = `${attachment.name} (${formatFileSize(attachment.size)})`;

    if (attachment.type.startsWith("audio/")) {
      const audio = document.createElement("audio");
      audio.controls = true;
      audio.src = attachment.dataUrl;
      item.append(audio);
      pendingAudioElement.append(item);
    } else {
      pendingFilesElement.append(item);
    }
  });
}

function renderTasks() {
  taskList.replaceChildren();
  const completedCount = tasks.filter((task) => task.completed).length;
  const progress = tasks.length ? Math.round((completedCount / tasks.length) * 100) : 0;
  const visibleTasks = tasks.filter((task) => {
    if (currentFilter === "pending") return !task.completed;
    if (currentFilter === "completed") return task.completed;
    return true;
  });

  progressLabel.textContent = tasks.length
    ? `${completedCount} de ${tasks.length} ${tasks.length === 1 ? "tarefa concluída" : "tarefas concluídas"}`
    : "Comece adicionando sua primeira tarefa";
  progressBar.setAttribute("aria-valuenow", String(progress));
  progressFill.style.width = `${progress}%`;
  emptyState.hidden = visibleTasks.length > 0;
  if (visibleTasks.length === 0) {
    emptyState.lastElementChild.textContent = tasks.length
      ? "Nenhuma tarefa nesta categoria."
      : "Ainda não há tarefas. Adicione a primeira acima.";
  }
  taskCount.textContent = `${tasks.length} ${tasks.length === 1 ? "tarefa" : "tarefas"}`;

  document.querySelectorAll("[data-filter]").forEach((button) => {
    const selected = button.dataset.filter === currentFilter;
    button.classList.toggle("is-selected", selected);
    button.setAttribute("aria-pressed", String(selected));
  });

  visibleTasks.forEach((task) => {
    const card = document.createElement("article");
    card.className = `task-card${task.completed ? " is-complete" : ""}`;

    const heading = document.createElement("div");
    heading.className = "task-card-heading";
    const title = document.createElement("h3");
    title.textContent = task.name;
    heading.append(title);

    const content = document.createElement("div");
    content.className = "task-content";
    content.append(heading);

    if (task.description) {
      const description = document.createElement("p");
      description.className = "task-description";
      description.textContent = task.description;
      content.append(description);
    }

    if (task.reminder) {
      const reminder = document.createElement("p");
      reminder.className = "task-detail";
      reminder.textContent = `Lembrete: ${new Date(task.reminder).toLocaleString("pt-BR")}`;
      content.append(reminder);
    }

    if (task.location) {
      const locationLink = document.createElement("a");
      locationLink.className = "task-detail";
      locationLink.href = `https://www.google.com/maps?q=${encodeURIComponent(
        `${task.location.latitude},${task.location.longitude}`
      )}`;
      locationLink.target = "_blank";
      locationLink.rel = "noopener noreferrer";
      locationLink.textContent = `Abrir localização (${task.location.latitude.toFixed(5)}, ${task.location.longitude.toFixed(5)})`;
      content.append(locationLink);
    }

    if (task.attachments && task.attachments.length > 0) {
      const attachments = document.createElement("div");
      attachments.className = "task-attachments";
      task.attachments.forEach((attachment) => {
        const item = document.createElement("div");
        item.className = "attachment-item";

        if (attachment.type.startsWith("image/")) {
          const image = document.createElement("img");
          image.src = attachment.dataUrl;
          image.alt = attachment.name;
          image.loading = "lazy";
          item.append(image);
        } else if (attachment.type.startsWith("audio/")) {
          const audio = document.createElement("audio");
          audio.controls = true;
          audio.src = attachment.dataUrl;
          item.append(audio);
        }

        const link = document.createElement("a");
        link.href = attachment.dataUrl;
        link.download = attachment.name;
        link.textContent = `${attachment.name} (${formatFileSize(attachment.size)})`;
        item.append(link);
        attachments.append(item);
      });
      content.append(attachments);
    }

    const actions = document.createElement("div");
    actions.className = "task-actions";
    const completeButton = document.createElement("button");
    completeButton.className = "task-complete-toggle";
    completeButton.type = "button";
    completeButton.textContent = task.completed ? "✓" : "";
    completeButton.setAttribute("aria-label", `${task.completed ? "Reabrir" : "Concluir"} tarefa ${task.name}`);
    completeButton.setAttribute("aria-pressed", String(task.completed));
    completeButton.title = task.completed ? "Reabrir tarefa" : "Concluir tarefa";
    completeButton.addEventListener("click", () => toggleTask(task.id));

    const shareButton = document.createElement("button");
    shareButton.className = "button button-secondary";
    shareButton.type = "button";
    shareButton.textContent = "Compartilhar";
    shareButton.addEventListener("click", () => shareTask(task));

    const deleteButton = document.createElement("button");
    deleteButton.className = "button button-danger";
    deleteButton.type = "button";
    deleteButton.textContent = "Excluir";
    deleteButton.setAttribute("aria-label", `Excluir tarefa ${task.name}`);
    deleteButton.addEventListener("click", () => deleteTask(task.id));

    actions.append(completeButton, shareButton, deleteButton);
    card.append(content, actions);
    taskList.append(card);
  });
}

function toggleTask(taskId) {
  const previousTasks = tasks;
  tasks = tasks.map((task) => task.id === taskId
    ? { ...task, completed: !task.completed }
    : task);
  if (saveTasks()) {
    renderTasks();
  } else {
    tasks = previousTasks;
  }
}

function deleteTask(taskId) {
  const previousTasks = tasks;
  tasks = tasks.filter((task) => task.id !== taskId);
  if (saveTasks()) {
    renderTasks();
    showStatus("Tarefa excluída.");
  } else {
    tasks = previousTasks;
  }
}

async function shareTask(task) {
  const text = task.description || "Tarefa criada no TaskFlow.";
  if (!navigator.share) {
    showStatus("O compartilhamento não está disponível neste navegador.", true);
    return;
  }

  try {
    await navigator.share({ title: task.name, text });
  } catch (error) {
    if (error.name !== "AbortError") {
      console.error("Não foi possível compartilhar a tarefa.", error);
      showStatus("Não foi possível compartilhar a tarefa.", true);
    }
  }
}

document.querySelector("#add-location").addEventListener("click", () => {
  if (!navigator.geolocation) {
    showStatus("A geolocalização não está disponível neste navegador.", true);
    return;
  }

  locationStatus.textContent = "Obtendo localização...";
  navigator.geolocation.getCurrentPosition(
    (position) => {
      pendingLocation = {
        latitude: position.coords.latitude,
        longitude: position.coords.longitude
      };
      locationStatus.textContent = `Localização adicionada (${pendingLocation.latitude.toFixed(5)}, ${pendingLocation.longitude.toFixed(5)}).`;
      showStatus("Localização obtida. Ela será salva junto com a tarefa.");
    },
    (error) => {
      console.error("Não foi possível obter a localização.", error);
      locationStatus.textContent = "Nenhuma localização adicionada.";
      showStatus("Não foi possível obter a localização. Verifique a permissão do navegador.", true);
    },
    { enableHighAccuracy: false, timeout: 10000 }
  );
});

taskFilesInput.addEventListener("change", async (event) => {
  const selectedFiles = Array.from(event.target.files || []);
  if (selectedFiles.length === 0) return;

  try {
    const attachments = await Promise.all(selectedFiles.map(fileToAttachment));
    pendingAttachments = pendingAttachments.concat(attachments);
    renderPendingAttachments();
    showStatus(`${attachments.length} arquivo(s) adicionado(s) à tarefa.`);
  } catch (error) {
    console.error("Não foi possível ler o arquivo selecionado.", error);
    showStatus("Não foi possível ler um dos arquivos selecionados.", true);
  } finally {
    taskFilesInput.value = "";
  }
});

startRecordingButton.addEventListener("click", async () => {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    showStatus("A gravação de áudio não está disponível neste navegador.", true);
    return;
  }

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    recordedChunks = [];
    mediaRecorder = new MediaRecorder(mediaStream);

    mediaRecorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) recordedChunks.push(event.data);
    });

    mediaRecorder.addEventListener("stop", async () => {
      const mimeType = mediaRecorder.mimeType || "audio/webm";
      const audioFile = new File(
        [new Blob(recordedChunks, { type: mimeType })],
        `gravacao-${Date.now()}.${mimeType.includes("ogg") ? "ogg" : "webm"}`,
        { type: mimeType }
      );
      try {
        pendingAttachments.push(await fileToAttachment(audioFile));
        renderPendingAttachments();
        showStatus("Gravação adicionada como anexo.");
      } catch (error) {
        console.error("Não foi possível processar a gravação.", error);
        showStatus("Não foi possível processar a gravação.", true);
      }
      mediaStream.getTracks().forEach((track) => track.stop());
      mediaStream = null;
      mediaRecorder = null;
      startRecordingButton.disabled = false;
      stopRecordingButton.disabled = true;
    });

    mediaRecorder.start();
    startRecordingButton.disabled = true;
    stopRecordingButton.disabled = false;
    showStatus("Gravando áudio...");
  } catch (error) {
    console.error("Não foi possível iniciar a gravação.", error);
    if (mediaStream) mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
    showStatus("Não foi possível acessar o microfone. Verifique a permissão do navegador.", true);
  }
});

stopRecordingButton.addEventListener("click", () => {
  if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
});

document.querySelector("#enable-notifications").addEventListener("click", async () => {
  if (!window.isSecureContext) {
    showStatus("Notificações precisam que o app seja aberto por HTTPS.", true);
    return;
  }
  if (!("Notification" in window)) {
    showStatus("As notificações não estão disponíveis neste navegador.", true);
    return;
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== "granted") {
      showStatus("Permissão negada. Libere as notificações nas configurações do site no navegador.", true);
      return;
    }
    await showSystemNotification("TaskFlow", { body: "Notificações ativadas!" });
    showStatus("Notificações ativadas.");
  } catch (error) {
    console.error("Não foi possível ativar as notificações.", error);
    showStatus("Não foi possível exibir a notificação. Confira se as notificações do navegador/site estão permitidas e recarregue a página.", true, 8000);
  }
});

document.querySelectorAll("[data-filter]").forEach((button) => {
  button.addEventListener("click", () => {
    currentFilter = button.dataset.filter;
    renderTasks();
  });
});

taskForm.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!taskForm.reportValidity()) return;

  const task = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    name: taskNameInput.value.trim(),
    description: taskDescriptionInput.value.trim(),
    reminder: taskReminderInput.value || null,
    location: pendingLocation,
    attachments: pendingAttachments,
    completed: false,
    reminded: false
  };

  if (!task.name) {
    taskNameInput.focus();
    showStatus("Informe o nome da tarefa.", true);
    return;
  }

  tasks.unshift(task);
  if (!saveTasks()) {
    tasks.shift();
    return;
  }

  taskForm.reset();
  pendingLocation = null;
  pendingAttachments = [];
  locationStatus.textContent = "Nenhuma localização adicionada.";
  renderPendingAttachments();
  renderTasks();
  showStatus("Tarefa adicionada.");
});

async function checkReminders() {
  if (reminderCheckRunning) return;
  const now = Date.now();
  let changed = false;

  reminderCheckRunning = true;
  try {
    for (const task of tasks) {
      if (!task.reminder || task.reminded || task.completed) continue;
      if (new Date(task.reminder).getTime() > now) continue;

      // 1) alerta na página (som + vibração + aviso), sempre
      alertInPage(task);

      // 2) notificação do sistema, se o usuário permitiu
      if ("Notification" in window && Notification.permission === "granted") {
        try {
          await showSystemNotification(`Lembrete: ${task.name}`, {
            body: task.description || "Sua tarefa está agendada para agora.",
            tag: task.id
          });
        } catch (error) {
          console.error("Não foi possível exibir a notificação do sistema.", error);
        }
      }

      task.reminded = true;
      changed = true;
    }

    if (changed) saveTasks();
  } finally {
    reminderCheckRunning = false;
  }
}

renderTasks();
checkReminders();
window.setInterval(checkReminders, 15000);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) checkReminders();
});
}
