package com.eduquest.service;

import com.eduquest.domain.*;
import com.eduquest.dto.*;
import com.eduquest.repository.*;
import com.fasterxml.jackson.databind.*;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.PlatformTransactionManager;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.*;
import java.time.format.DateTimeParseException;
import java.util.*;

@Service
public class SyncService {
    private static final Logger log = LoggerFactory.getLogger(SyncService.class);
    private final TransactionTemplate transaction;
    private final JdbcTemplate jdbc;
    private final ObjectMapper json;
    private final StudentProgressService progress;
    private final StudentProgressRepository progressRows;
    private final ActivityRepository activities;
    private final ModuleRepository modules;
    private final XpService xp;
    private final StudentModuleProgressService moduleProgress;
    private final ActivityCompletionService completion;

    public SyncService(PlatformTransactionManager manager, JdbcTemplate jdbc, ObjectMapper mapper,
                       StudentProgressService progress, StudentProgressRepository progressRows,
                       ActivityRepository activities, ModuleRepository modules, XpService xp,
                       StudentModuleProgressService moduleProgress, ActivityCompletionService completion) {
        this.transaction = new TransactionTemplate(manager);
        this.jdbc = jdbc;
        this.json = mapper.copy().enable(SerializationFeature.ORDER_MAP_ENTRIES_BY_KEYS);
        this.progress = progress;
        this.progressRows = progressRows;
        this.activities = activities;
        this.modules = modules;
        this.xp = xp;
        this.moduleProgress = moduleProgress;
        this.completion = completion;
    }

    public SyncResponse processSync(SyncRequestDto request) {
        SyncResponse response = new SyncResponse();
        for (SyncItemDto item : request.getItems() == null ? List.<SyncItemDto>of() : request.getItems()) {
            String id = item == null ? null : item.getId();
            try {
                String status = transaction.execute(tx -> apply(request.getStudentId(), item));
                response.getSyncedItems().add(id);
                response.getResults().add(new SyncResponse.ItemResult(id, status, null));
            } catch (RuntimeException ex) {
                boolean rejected = ex instanceof IllegalArgumentException;
                String message = rejected || ex instanceof WaitingForCompletion ? ex.getMessage() : "Temporary processing failure.";
                if (!rejected && !(ex instanceof WaitingForCompletion)) log.warn("Sync transaction rolled back", ex);
                response.getFailedItems().add(id);
                response.getErrors().add(message);
                response.getResults().add(new SyncResponse.ItemResult(id, rejected ? "REJECTED" : "RETRY", message));
            }
        }
        response.setSuccess(response.getFailedItems().isEmpty());
        return response;
    }

    private String apply(Long owner, SyncItemDto item) {
        if (owner == null || item == null || item.getId() == null || item.getId().isBlank() || item.getId().length() > 255)
            throw new IllegalArgumentException("Student and action ID required.");
        JsonNode payload = parsePayload(item.getPayload());
        if (payload.has("studentId") && payload.path("studentId").asLong(-1) != owner)
            throw new IllegalArgumentException("Inconsistent student.");
        String type = Objects.toString(item.getActionType(), "").toUpperCase(Locale.ROOT);
        if (!Set.of("COMPLETE_ACTIVITY", "UPDATE_PROGRESS", "EARN_XP").contains(type))
            throw new IllegalArgumentException("Unknown action type.");
        Long activityId = item.getActivityId() == null ? payload.path("activityId").asLong(-1) : item.getActivityId();
        if (activityId <= 0 || (payload.has("activityId") && payload.get("activityId").asLong(-1) != activityId))
            throw new IllegalArgumentException("Inconsistent activity.");
        Integer score = item.getScore();
        if (score == null && payload.has("score")) score = payload.get("score").asInt(-1);
        if (score != null && (score < 0 || score > 100 || (payload.has("score") && payload.get("score").asInt(-1) != score)))
            throw new IllegalArgumentException("Invalid score.");
        String dateText = item.getCompletedAt() == null ? payload.path("completedAt").asText(null) : item.getCompletedAt();
        Instant event = null;
        if (dateText != null) {
            try {
                event = Instant.parse(dateText);
                if (payload.has("completedAt") && !event.equals(Instant.parse(payload.get("completedAt").asText())))
                    throw new IllegalArgumentException("Inconsistent event time.");
            } catch (DateTimeParseException ex) { throw new IllegalArgumentException("Event time requires an offset."); }
        }
        if (event != null && event.isAfter(Instant.now().plusSeconds(300))) throw new IllegalArgumentException("Event time exceeds clock tolerance.");
        boolean earn = type.equals("EARN_XP");
        if (!earn && event == null) throw new IllegalArgumentException("Missing event time.");
        String hash = hash(Arrays.asList(type, activityId, score, event == null ? null : event.toString(), json.convertValue(payload, Map.class)));
        int inserted = jdbc.update("""
                insert into sync_queue(student_id, client_queue_item_id, action_type, payload_json, payload_hash, status, created_at)
                values(?,?,?,?,?,'PROCESSING',current_timestamp)
                on conflict (student_id,client_queue_item_id) where payload_hash is not null do nothing
                """, owner,item.getId(),type,payload.toString(),hash);
        if (inserted == 0) {
            String prior = jdbc.queryForObject("select payload_hash from sync_queue where student_id=? and client_queue_item_id=? and payload_hash is not null", String.class, owner,item.getId());
            if (!hash.equals(prior)) throw new IllegalArgumentException("Action ID already used for different content.");
            return "REPLAY";
        }
        List<Map<String,Object>> legacy = jdbc.queryForList("select action_type,payload_json from sync_queue where student_id=? and client_queue_item_id=? and status='COMPLETED' and payload_hash is null", owner,item.getId());
        if (!legacy.isEmpty()) {
            for (var row : legacy) {
                if (!type.equalsIgnoreCase((String)row.get("action_type")) || payload.isEmpty() || !payload.equals(parsePayload((String)row.get("payload_json"))))
                    throw new IllegalArgumentException("Historical action cannot be matched to this payload.");
            }
        } else {
            Student student = xp.lockStudent(owner);
            Activity a = activities.findById(activityId).orElseThrow(() -> new IllegalArgumentException("Unknown activity."));
            Long classroom = student.getClassroom() == null ? null : student.getClassroom().getId();
            if (a.getStatus() != ActivityStatus.PUBLISHED || !a.getVisibleToStudents() ||
                    (a.getAssignedClassroomId() != null && !a.getAssignedClassroomId().equals(classroom)))
                throw new IllegalArgumentException("Activity unavailable to student.");
            if (a.getModuleId() != null) {
                var module = modules.findById(a.getModuleId()).orElseThrow(() -> new IllegalArgumentException("Unknown module."));
                if (module.getStatus() != ActivityStatus.PUBLISHED || (module.getClassroomId() != null && !module.getClassroomId().equals(classroom)))
                    throw new IllegalArgumentException("Module unavailable to student.");
            }
            if (earn) {
                // Older clients queue a separate provisional XP acknowledgement.
                // The completion transaction owns the actual award.
                if (progressRows.findByStudentIdAndActivityId(owner,activityId).filter(StudentProgress::isCompleted).isEmpty())
                    throw new WaitingForCompletion();
            } else {
                if (score == null && a.getActivityType() != ActivityType.LESSON) throw new IllegalArgumentException("Score required.");
                boolean done = completion.isActivityCompleted(a, score, payload.path("completed").asBoolean(type.equals("COMPLETE_ACTIVITY")));
                ZonedDateTime local = event.atZone(student.schoolZone());
                progress.saveProgress(owner,activityId,score,done,local.toLocalDateTime());
                if (done) {
                    xp.awardXp(student,activityId,a.getXpReward() == null ? 10 : a.getXpReward(),"ACTIVITY_COMPLETION",local.toLocalDate());
                    if (a.getModuleId() != null) moduleProgress.updateModuleProgress(owner,a.getModuleId());
                }
            }
        }
        jdbc.update("update sync_queue set status='COMPLETED',processed_at=current_timestamp where student_id=? and client_queue_item_id=? and payload_hash is not null",owner,item.getId());
        return legacy.isEmpty() ? "APPLIED" : "REPLAY";
    }

    private JsonNode parsePayload(String text) {
        try {
            JsonNode node = json.readTree(text == null ? "{}" : text);
            if (node != null && node.isObject()) return node;
        } catch (com.fasterxml.jackson.core.JsonProcessingException ignored) { }
        throw new IllegalArgumentException("Invalid action payload.");
    }

    private String hash(Object fields) {
        try {
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(json.writeValueAsBytes(fields)));
        } catch (NoSuchAlgorithmException | com.fasterxml.jackson.core.JsonProcessingException ex) {
            throw new IllegalStateException("Cannot fingerprint action", ex);
        }
    }

    private static class WaitingForCompletion extends RuntimeException {
        WaitingForCompletion() { super("Waiting for the associated completion."); }
    }
}
