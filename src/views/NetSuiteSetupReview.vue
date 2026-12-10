<template>
  <ion-page>
    <ion-header>
      <ion-toolbar>
        <ion-buttons slot="start">
          <ion-back-button default-href="/netsuite" />
        </ion-buttons>
        <ion-title>{{ translate("Review setup") }}</ion-title>
      </ion-toolbar>
      <ion-toolbar>
        <ion-segment scrollable :value="tab" @ion-change="openTab(String($event.detail.value))">
          <ion-segment-button v-for="reviewTab in REVIEW_TABS" :key="reviewTab.id" :value="reviewTab.id" :data-testid="`netsuite-review-tab-${reviewTab.id}`">
            <ion-label>{{ translate(reviewTab.label) }}<template v-if="actionCounts[reviewTab.id]"> ({{ actionCounts[reviewTab.id] }})</template></ion-label>
          </ion-segment-button>
        </ion-segment>
      </ion-toolbar>
    </ion-header>

    <ion-content>
      <ion-item v-if="focusedId && tab !== 'sharing'" lines="none" data-testid="netsuite-review-focused">
        <ion-label class="section-note">{{ translate("Showing one row.") }}</ion-label>
        <ion-button slot="end" fill="clear" data-testid="netsuite-review-show-all" @click="focusedId = undefined">{{ translate("Show all rows") }}</ion-button>
      </ion-item>

      <ion-card v-if="currentList.loadError.value" data-testid="netsuite-review-error">
        <ion-card-content>
          {{ translate("Could not read this list from NetSuite.") }}
          <p>{{ currentList.loadError.value }}</p>
        </ion-card-content>
      </ion-card>

      <ion-list v-if="currentList.isLoading.value">
        <ion-item><ion-skeleton-text :animated="true" /></ion-item>
      </ion-list>

      <template v-else-if="tab === 'subsidiaries'">
        <ion-item v-if="!shownSubsidiariesDiffer.length && !shownSubsidiariesByHand.length" lines="none" data-testid="netsuite-review-subsidiaries-done">
          <ion-label>{{ translate("Nothing needs action.") }}</ion-label>
        </ion-item>

        <template v-if="shownSubsidiariesDiffer.length">
          <div class="header ion-margin-top" data-testid="netsuite-review-subsidiaries-differ">
            <ion-item lines="none">
              <ion-icon slot="start" :icon="businessOutline" />
              <ion-label>
                {{ translate("Company setup differs from NetSuite ({count})", { count: shownSubsidiariesDiffer.length }) }}
                <p>{{ translate("The OMS company does not have the roles or parent company NetSuite uses.") }}</p>
              </ion-label>
            </ion-item>
          </div>
          <ion-list-header class="results-header">
            <span class="results-header-start">
              <ion-checkbox :checked="allSubsidiariesSelected" :indeterminate="someSubsidiariesSelected && !allSubsidiariesSelected" :aria-label="translate('Select all')"
                data-testid="netsuite-review-subsidiaries-select-all" @ion-change="selectAllSubsidiaries(Boolean($event.detail.checked))" />
            </span>
            <ion-label>{{ translate(shownSubsidiariesDiffer.length === 1 ? "1 company" : "{count} companies", { count: shownSubsidiariesDiffer.length }) }}</ion-label>
          </ion-list-header>
          <div v-for="subsidiary in shownSubsidiariesDiffer" :key="subsidiary.subsidiaryId" class="list-item change-row ion-padding-end"
            :data-testid="`netsuite-review-subsidiary-${subsidiary.subsidiaryId}`" @click="toggleChoice(selectedSubsidiaryIds, subsidiary.subsidiaryId)">
            <ion-item lines="none">
              <ion-checkbox slot="start" :checked="selectedSubsidiaryIds.includes(subsidiary.subsidiaryId)" :aria-label="translate('Select company')" />
              <ion-label>
                {{ translate("{name} ({id})", { name: subsidiary.name, id: subsidiary.subsidiaryId }) }}
                <p>{{ subsidiary.organizationPartyIds[0] ?? translate("No OMS organization") }}</p>
                <p v-for="mark in subsidiaryMarks(subsidiary)" :key="mark"><ion-text color="warning">{{ mark }}</ion-text></p>
                <p v-if="lastChangeLine(subsidiary.lastChange)">{{ lastChangeLine(subsidiary.lastChange) }}</p>
              </ion-label>
              <ion-badge slot="end" :color="REVIEW_STATUS_COLORS[reviewStatus(subsidiary, Boolean(subsidiary.organizationPartyIds.length))]">{{ translate(REVIEW_STATUS_LABELS[reviewStatus(subsidiary, Boolean(subsidiary.organizationPartyIds.length))]) }}</ion-badge>
            </ion-item>
            <ion-label class="row-changes">
              <p v-for="change in subsidiary.changes" :key="describeChange(change)">{{ describeChange(change) }}</p>
              <p v-if="!subsidiary.changes.length"><ion-text color="warning">{{ translate(REFUSAL_REASONS.PARENT_NOT_SET_UP) }}</ion-text></p>
            </ion-label>
          </div>
        </template>

        <ion-accordion-group multiple :value="openSubsidiarySections" @ion-change="openSubsidiarySections = $event.detail.value ?? []">
          <ion-accordion v-if="shownSubsidiariesByHand.length" value="byHand" data-testid="netsuite-review-subsidiaries-by-hand">
            <ion-item slot="header">
              <ion-label>
                {{ translate("Fix by hand ({count})", { count: shownSubsidiariesByHand.length }) }}
                <p class="section-note">{{ translate("These need a change to an OMS organization. This page cannot fix them.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="subsidiary in shownSubsidiariesByHand" :key="subsidiary.subsidiaryId" :button="Boolean(subsidiary.organizationPartyIds.length)" :detail="Boolean(subsidiary.organizationPartyIds.length)"
                :data-testid="`netsuite-review-subsidiary-open-${subsidiary.subsidiaryId}`" @click="subsidiary.organizationPartyIds.length && openOrganization(subsidiary.organizationPartyIds[0])">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: subsidiary.name, id: subsidiary.subsidiaryId }) }}</h2>
                  <p v-for="partyId in subsidiary.organizationPartyIds" :key="partyId">{{ translate("OMS organization: {partyId}", { partyId }) }}</p>
                  <p v-for="refusal in subsidiary.refusals" :key="refusal.reason"><ion-text color="warning">{{ translate(REFUSAL_REASONS[refusal.reason] ?? refusal.message) }}</ion-text></p>
                </ion-label>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownSubsidiariesUnused.length" value="unused" data-testid="netsuite-review-subsidiaries-unused">
            <ion-item slot="header">
              <ion-label>
                {{ translate("NetSuite companies the OMS does not use ({count})", { count: shownSubsidiariesUnused.length }) }}
                <p class="section-note">{{ translate("For information. Nothing to do.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="subsidiary in shownSubsidiariesUnused" :key="subsidiary.subsidiaryId" :data-testid="`netsuite-review-subsidiary-${subsidiary.subsidiaryId}`">
                <ion-label class="ion-text-wrap">
                  {{ translate("{name} ({id})", { name: subsidiary.name, id: subsidiary.subsidiaryId }) }}
                  <p>{{ translate(subsidiary.isElimination === "Y" ? "Exists only for accounting." : "Inactive in NetSuite.") }}</p>
                </ion-label>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownSubsidiariesMatching.length" value="matching" data-testid="netsuite-review-subsidiaries-matching">
            <ion-item slot="header">
              <ion-label>{{ translate("Match NetSuite ({count})", { count: shownSubsidiariesMatching.length }) }}</ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="subsidiary in shownSubsidiariesMatching" :key="subsidiary.subsidiaryId" button detail
                :data-testid="`netsuite-review-subsidiary-open-${subsidiary.subsidiaryId}`" @click="openOrganization(subsidiary.organizationPartyIds[0])">
                <ion-label class="ion-text-wrap">
                  <h2>{{ subsidiary.organizationPartyIds[0] }}</h2>
                  <p>{{ translate("NetSuite subsidiary {name} ({id})", { name: subsidiary.name, id: subsidiary.subsidiaryId }) }}</p>
                  <p v-for="mark in subsidiaryMarks(subsidiary)" :key="mark"><ion-text color="warning">{{ mark }}</ion-text></p>
                  <p v-if="lastChangeLine(subsidiary.lastChange)">{{ lastChangeLine(subsidiary.lastChange) }}</p>
                </ion-label>
                <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.MATCHES">{{ translate(REVIEW_STATUS_LABELS.MATCHES) }}</ion-badge>
              </ion-item>
            </ion-list>
          </ion-accordion>
        </ion-accordion-group>
      </template>

      <template v-else-if="tab === 'locations'">
        <ion-item v-if="!shownWrongCompany.length && !shownFacilitiesWithoutId.length" lines="none" data-testid="netsuite-review-locations-done">
          <ion-label>{{ translate("Nothing needs action.") }}</ion-label>
        </ion-item>

        <template v-if="shownWrongCompany.length">
          <div class="header ion-margin-top" data-testid="netsuite-review-locations-wrong-company">
            <ion-item lines="none">
              <ion-icon slot="start" :icon="businessOutline" />
              <ion-label>
                {{ translate("Company differs from NetSuite ({count})", { count: shownWrongCompany.length }) }}
                <p>{{ translate("The OMS company of these locations is not the company NetSuite uses.") }}</p>
              </ion-label>
            </ion-item>
          </div>
          <ion-list-header class="results-header">
            <span class="results-header-start">
              <ion-checkbox :checked="allWrongCompanySelected" :indeterminate="someWrongCompanySelected && !allWrongCompanySelected" :aria-label="translate('Select all')"
                data-testid="netsuite-review-locations-select-all" @ion-change="selectAllWrongCompany(Boolean($event.detail.checked))" />
            </span>
            <ion-label>{{ translate(shownWrongCompany.length === 1 ? "1 location" : "{count} locations", { count: shownWrongCompany.length }) }}</ion-label>
          </ion-list-header>
          <div v-for="facility in shownWrongCompany" :key="facility.facilityId" class="list-item location-row ion-padding-end"
            :data-testid="`netsuite-review-location-${facility.externalId}`" @click="toggleChoice(selectedFacilityIds, facility.facilityId)">
            <ion-item lines="none">
              <ion-checkbox slot="start" :checked="selectedFacilityIds.includes(facility.facilityId)" :aria-label="translate('Select location')" />
              <ion-label>
                {{ facility.facilityName ?? facility.facilityId }}
                <p>{{ facility.facilityId }}</p>
                <p v-if="lastChangeLine(facility.lastChange)">{{ lastChangeLine(facility.lastChange) }}</p>
              </ion-label>
              <ion-badge slot="end" :color="REVIEW_STATUS_COLORS[reviewStatus(facility, true)]">{{ translate(REVIEW_STATUS_LABELS[reviewStatus(facility, true)]) }}</ion-badge>
            </ion-item>
            <ion-label>
              {{ companyName(facility.ownerPartyId) ?? "-" }}
              <p>{{ translate("OMS company") }}</p>
            </ion-label>
            <ion-label>
              {{ companyName(facility.targetOwnerPartyId) }}
              <p>{{ translate("NetSuite company") }}</p>
            </ion-label>
          </div>
        </template>

        <template v-if="shownFacilitiesWithoutId.length">
          <div class="header ion-margin-top" data-testid="netsuite-review-locations-without-id">
            <ion-item lines="none">
              <ion-icon slot="start" :icon="linkOutline" />
              <ion-label>
                {{ translate("OMS locations with no NetSuite id ({count})", { count: shownFacilitiesWithoutId.length }) }}
                <p>{{ translate("Add the id of each one's NetSuite location.") }}</p>
              </ion-label>
            </ion-item>
          </div>
          <div v-for="facility in shownFacilitiesWithoutId" :key="facility.facilityId" class="list-item id-row ion-padding-end"
            :data-testid="`netsuite-review-facility-${facility.facilityId}`">
            <ion-item lines="none">
              <ion-icon slot="start" :icon="storefrontOutline" />
              <ion-label>
                {{ facility.facilityName ?? facility.facilityId }}
                <p>{{ facility.facilityId }}</p>
              </ion-label>
              <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.NEW">{{ translate(REVIEW_STATUS_LABELS.NEW) }}</ion-badge>
            </ion-item>
            <ion-label>
              -
              <p>{{ translate("NetSuite ID") }}</p>
            </ion-label>
            <ion-button size="small" fill="outline" :disabled="!locationSections.unused.length || isSaving"
              :data-testid="`netsuite-review-facility-add-id-${facility.facilityId}`" @click="chooseNetSuiteLocation(facility)">
              <ion-icon :icon="addOutline" />
              <ion-label>{{ translate("NetSuite ID") }}</ion-label>
            </ion-button>
          </div>
        </template>

        <ion-accordion-group multiple :value="openLocationSections" @ion-change="openLocationSections = $event.detail.value ?? []">
          <ion-accordion v-if="shownByHand.length" value="byHand" data-testid="netsuite-review-locations-by-hand">
            <ion-item slot="header">
              <ion-label>
                {{ translate("Fix by hand ({count})", { count: shownByHand.length }) }}
                <p class="section-note">{{ translate("These need a change to the OMS location or in NetSuite. This page cannot fix them.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="facility in shownByHand" :key="facility.facilityId" button detail
                :data-testid="`netsuite-review-facility-open-${facility.facilityId}`" @click="openFacility(facility.facilityId)">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: facility.facilityName ?? facility.facilityId, id: facility.facilityId }) }}</h2>
                  <p>{{ translate("NetSuite location {name} ({id})", { name: netSuiteLocationName(facility.externalId) ?? "", id: facility.externalId }) }}</p>
                  <p v-for="refusal in facility.refusals" :key="refusal.reason"><ion-text color="warning">{{ translate(REFUSAL_REASONS[refusal.reason] ?? refusal.message) }}</ion-text></p>
                  <p v-if="isSharedNetSuiteId(facility)"><ion-text color="warning">{{ translate("More than one OMS location has this NetSuite id.") }}</ion-text></p>
                </ion-label>
                <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.CANNOT_SAVE">{{ translate(REVIEW_STATUS_LABELS.CANNOT_SAVE) }}</ion-badge>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownUnused.length" value="unused" data-testid="netsuite-review-locations-unused">
            <ion-item slot="header">
              <ion-label>
                {{ translate("NetSuite locations the OMS does not use ({count})", { count: shownUnused.length }) }}
                <p class="section-note">{{ translate("For information. Nothing to do unless the OMS needs one of them.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="location in shownUnused" :key="location.netSuiteLocationId" :data-testid="`netsuite-review-location-${location.netSuiteLocationId}`">
                <ion-label class="ion-text-wrap">
                  {{ translate("{name} ({id})", { name: location.name, id: location.netSuiteLocationId }) }}
                  <p>{{ subsidiaryName(location.subsidiaryId) }}</p>
                </ion-label>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownMatching.length" value="matching" data-testid="netsuite-review-locations-matching">
            <ion-item slot="header">
              <ion-label>{{ translate("Match NetSuite ({count})", { count: shownMatching.length }) }}</ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="facility in shownMatching" :key="facility.facilityId" button detail
                :data-testid="`netsuite-review-facility-open-${facility.facilityId}`" @click="openFacility(facility.facilityId)">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: facility.facilityName ?? facility.facilityId, id: facility.facilityId }) }}</h2>
                  <p>{{ translate("NetSuite location {name} ({id})", { name: netSuiteLocationName(facility.externalId) ?? "", id: facility.externalId }) }}</p>
                  <p v-if="lastChangeLine(facility.lastChange)">{{ lastChangeLine(facility.lastChange) }}</p>
                </ion-label>
                <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.MATCHES">{{ translate(REVIEW_STATUS_LABELS.MATCHES) }}</ion-badge>
              </ion-item>
            </ion-list>
          </ion-accordion>
        </ion-accordion-group>
      </template>

      <template v-else-if="tab === 'departments'">
        <ion-item v-if="!shownDepartmentsDiffer.length && (focusedId || !departmentsWithUnknownId.length)" lines="none" data-testid="netsuite-review-departments-done">
          <ion-label>{{ translate("Nothing needs action.") }}</ion-label>
        </ion-item>

        <template v-if="shownDepartmentsDiffer.length">
          <div class="header ion-margin-top" data-testid="netsuite-review-departments-differ">
            <ion-item lines="none">
              <ion-icon slot="start" :icon="peopleOutline" />
              <ion-label>
                {{ translate("Department differs from NetSuite ({count})", { count: shownDepartmentsDiffer.length }) }}
                <p>{{ translate("The OMS department does not have the name, roles or companies NetSuite uses.") }}</p>
              </ion-label>
            </ion-item>
          </div>
          <ion-list-header class="results-header">
            <span class="results-header-start">
              <ion-checkbox :checked="allDepartmentsSelected" :indeterminate="someDepartmentsSelected && !allDepartmentsSelected" :aria-label="translate('Select all')"
                data-testid="netsuite-review-departments-select-all" @ion-change="selectAllDepartments(Boolean($event.detail.checked))" />
            </span>
            <ion-label>{{ translate(shownDepartmentsDiffer.length === 1 ? "1 department" : "{count} departments", { count: shownDepartmentsDiffer.length }) }}</ion-label>
          </ion-list-header>
          <div v-for="department in shownDepartmentsDiffer" :key="department.netSuiteDepartmentId" class="list-item change-row ion-padding-end"
            :data-testid="`netsuite-review-department-${department.netSuiteDepartmentId}`" @click="toggleChoice(selectedDepartmentIds, department.netSuiteDepartmentId)">
            <ion-item lines="none">
              <ion-checkbox slot="start" :checked="selectedDepartmentIds.includes(department.netSuiteDepartmentId)" :aria-label="translate('Select department')" />
              <ion-label>
                {{ translate("{name} ({id})", { name: department.name, id: department.netSuiteDepartmentId }) }}
                <p>{{ department.organizationPartyIds[0] ?? translate("No OMS organization") }}</p>
                <p v-if="department.isInactive === 'Y'">{{ translate("Inactive in NetSuite") }}</p>
                <p v-if="isNameDifferent(department.name, department.groupName)"><ion-text color="warning">{{ translate("The OMS name is {name}", { name: department.groupName }) }}</ion-text></p>
                <p v-if="lastChangeLine(department.lastChange)">{{ lastChangeLine(department.lastChange) }}</p>
              </ion-label>
              <ion-badge slot="end" :color="REVIEW_STATUS_COLORS[reviewStatus(department, Boolean(department.organizationPartyIds.length))]">{{ translate(REVIEW_STATUS_LABELS[reviewStatus(department, Boolean(department.organizationPartyIds.length))]) }}</ion-badge>
            </ion-item>
            <ion-label class="row-changes">
              <p v-for="change in department.changes" :key="describeChange(change)">{{ describeChange(change) }}</p>
            </ion-label>
          </div>
        </template>

        <ion-accordion-group multiple :value="openDepartmentSections" @ion-change="openDepartmentSections = $event.detail.value ?? []">
          <ion-accordion v-if="!focusedId && storeDepartments.length" value="stores" data-testid="netsuite-review-departments-stores">
            <ion-item slot="header">
              <ion-label>
                {{ translate("Store departments ({count})", { count: storeDepartments.length }) }}
                <p class="section-note">{{ translate("The NetSuite department each OMS location books to, for orders and for returns.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="storeDepartment in storeDepartments" :key="storeDepartment.facility.facilityId"
                :data-testid="`netsuite-review-store-department-${storeDepartment.facility.facilityId}`">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: storeDepartment.facility.facilityName ?? storeDepartment.facility.facilityId, id: storeDepartment.facility.facilityId }) }}</h2>
                  <p>{{ storeDepartmentLine(storeDepartment.mapping) }}</p>
                  <p v-if="storeDepartment.mapping && storeDepartment.mapping.returnDepartmentId !== storeDepartment.mapping.departmentExternalId">
                    <ion-text color="warning">{{ translate("Orders use department {orders}. Returns use department {returns}.", { orders: storeDepartment.mapping.departmentExternalId ?? translate("none"), returns: storeDepartment.mapping.returnDepartmentId ?? translate("none") }) }}</ion-text>
                  </p>
                  <p v-if="lastChangeLine(storeDepartment.mapping?.lastChange)">{{ lastChangeLine(storeDepartment.mapping?.lastChange) }}</p>
                </ion-label>
                <ion-button slot="end" size="small" fill="outline" :disabled="isSaving"
                  :data-testid="`netsuite-review-store-department-map-${storeDepartment.facility.facilityId}`" @click="chooseNetSuiteDepartment(storeDepartment.facility)">
                  <ion-icon :icon="addOutline" />
                  <ion-label>{{ translate("Map to a department") }}</ion-label>
                </ion-button>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownDepartmentsByHand.length || (!focusedId && departmentsWithUnknownId.length)" value="byHand" data-testid="netsuite-review-departments-by-hand">
            <ion-item slot="header">
              <ion-label>
                {{ translate("Fix by hand ({count})", { count: shownDepartmentsByHand.length + (focusedId ? 0 : departmentsWithUnknownId.length) }) }}
                <p class="section-note">{{ translate("These need a change to an OMS department or its company. This page cannot fix them.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="department in shownDepartmentsByHand" :key="department.netSuiteDepartmentId" :button="Boolean(department.organizationPartyIds.length)" :detail="Boolean(department.organizationPartyIds.length)"
                :data-testid="`netsuite-review-department-${department.netSuiteDepartmentId}`" @click="department.organizationPartyIds.length && openOrganization(department.organizationPartyIds[0])">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: department.name, id: department.netSuiteDepartmentId }) }}</h2>
                  <p v-for="partyId in department.organizationPartyIds" :key="partyId">{{ translate("OMS organization: {partyId}", { partyId }) }}</p>
                  <p v-for="refusal in department.refusals" :key="refusal.reason"><ion-text color="warning">{{ translate(REFUSAL_REASONS[refusal.reason] ?? refusal.message) }}</ion-text></p>
                </ion-label>
                <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.CANNOT_SAVE">{{ translate(REVIEW_STATUS_LABELS.CANNOT_SAVE) }}</ion-badge>
              </ion-item>
              <template v-if="!focusedId">
                <ion-item v-for="department in departmentsWithUnknownId" :key="department.partyId" button detail
                  :data-testid="`netsuite-review-department-open-${department.partyId}`" @click="openOrganization(department.partyId)">
                  <ion-label class="ion-text-wrap">
                    <h2>{{ translate("{name} ({id})", { name: department.groupName ?? department.partyId, id: department.partyId }) }}</h2>
                    <p><ion-text color="warning">{{ department.externalId ? translate("It has NetSuite id {id}, but NetSuite has no department with this id.", { id: department.externalId }) : translate("No NetSuite id") }}</ion-text></p>
                  </ion-label>
                </ion-item>
              </template>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownDepartmentsUnused.length" value="unused" data-testid="netsuite-review-departments-unused">
            <ion-item slot="header">
              <ion-label>
                {{ translate("NetSuite departments the OMS cannot use ({count})", { count: shownDepartmentsUnused.length }) }}
                <p class="section-note">{{ translate("For information. Nothing to do unless the OMS needs one of them.") }}</p>
              </ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="department in shownDepartmentsUnused" :key="department.netSuiteDepartmentId" :data-testid="`netsuite-review-department-${department.netSuiteDepartmentId}`">
                <ion-label class="ion-text-wrap">
                  {{ translate("{name} ({id})", { name: department.name, id: department.netSuiteDepartmentId }) }}
                  <p v-for="refusal in department.refusals" :key="refusal.reason">{{ translate(REFUSAL_REASONS[refusal.reason] ?? refusal.message) }}</p>
                </ion-label>
              </ion-item>
            </ion-list>
          </ion-accordion>

          <ion-accordion v-if="shownDepartmentsMatching.length" value="matching" data-testid="netsuite-review-departments-matching">
            <ion-item slot="header">
              <ion-label>{{ translate("Match NetSuite ({count})", { count: shownDepartmentsMatching.length }) }}</ion-label>
            </ion-item>
            <ion-list slot="content" lines="full">
              <ion-item v-for="department in shownDepartmentsMatching" :key="department.netSuiteDepartmentId" button detail
                :data-testid="`netsuite-review-department-open-${department.organizationPartyIds[0]}`" @click="openOrganization(department.organizationPartyIds[0])">
                <ion-label class="ion-text-wrap">
                  <h2>{{ translate("{name} ({id})", { name: department.groupName ?? department.organizationPartyIds[0], id: department.organizationPartyIds[0] }) }}</h2>
                  <p>{{ translate("NetSuite department {name} ({id})", { name: department.name, id: department.netSuiteDepartmentId }) }}</p>
                  <p v-if="lastChangeLine(department.lastChange)">{{ lastChangeLine(department.lastChange) }}</p>
                </ion-label>
                <ion-badge slot="end" :color="REVIEW_STATUS_COLORS.MATCHES">{{ translate(REVIEW_STATUS_LABELS.MATCHES) }}</ion-badge>
              </ion-item>
            </ion-list>
          </ion-accordion>
        </ion-accordion-group>
      </template>

      <template v-else-if="tab === 'sharing'">
        <ion-item lines="none">
          <ion-label class="ion-text-wrap section-note">{{ translate("NetSuite's records of which company may use another company's locations. For review only.") }}</ion-label>
        </ion-item>
        <ion-list lines="full" data-testid="netsuite-review-sharing">
          <ion-item v-if="isSharingOff" data-testid="netsuite-review-sharing-off"><ion-label class="ion-text-wrap">{{ translate("Cross-company location sharing is not switched on in this NetSuite account. Each company uses only its own locations.") }}</ion-label></ion-item>
          <ion-item v-else-if="!sharing.rows.value.length"><ion-label>{{ translate("NetSuite has no location sharing records.") }}</ion-label></ion-item>
          <ion-item v-for="group in sharingGroups" :key="group.originatingSubsidiaryId" :data-testid="`netsuite-review-sharing-${group.originatingSubsidiaryId}`">
            <ion-label class="ion-text-wrap">
              <h2>{{ translate("{company} may use the locations of:", { company: group.originatingSubsidiaryName }) }}</h2>
              <p v-for="relationship in group.relationships" :key="relationship.relationshipId">{{ sharingLine(relationship) }}</p>
            </ion-label>
          </ion-item>
        </ion-list>
      </template>
    </ion-content>

    <ion-footer v-if="tab === 'subsidiaries' && shownSubsidiariesDiffer.length" data-testid="netsuite-review-subsidiaries-footer">
      <ion-toolbar>
        <ion-title size="small">{{ selectedSubsidiaryIds.length }} {{ translate("selected") }}</ion-title>
        <ion-buttons slot="end">
          <ion-button :disabled="!selectedSubsidiaryIds.length || isSaving" data-testid="netsuite-review-subsidiaries-use-netsuite" @click="saveSelectedSubsidiaries()">
            {{ translate("Use NetSuite") }}
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-footer>

    <ion-footer v-if="tab === 'locations' && shownWrongCompany.length" data-testid="netsuite-review-locations-footer">
      <ion-toolbar>
        <ion-title size="small">{{ selectedFacilityIds.length }} {{ translate("selected") }}</ion-title>
        <ion-buttons slot="end">
          <ion-button :disabled="!selectedFacilityIds.length || isSaving" data-testid="netsuite-review-locations-use-netsuite" @click="saveSelectedFacilities()">
            {{ translate("Use NetSuite company") }}
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-footer>

    <ion-footer v-if="tab === 'departments' && shownDepartmentsDiffer.length" data-testid="netsuite-review-departments-footer">
      <ion-toolbar>
        <ion-title size="small">{{ selectedDepartmentIds.length }} {{ translate("selected") }}</ion-title>
        <ion-buttons slot="end">
          <ion-button :disabled="!selectedDepartmentIds.length || isSaving" data-testid="netsuite-review-departments-use-netsuite" @click="saveSelectedDepartments()">
            {{ translate("Use NetSuite") }}
          </ion-button>
        </ion-buttons>
      </ion-toolbar>
    </ion-footer>
  </ion-page>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { useRoute } from "vue-router";
import {
  IonAccordion, IonAccordionGroup, IonBackButton, IonBadge, IonButton, IonButtons, IonCard, IonCardContent, IonCheckbox, IonContent, IonFooter, IonHeader, IonIcon, IonItem, IonLabel, IonList, IonListHeader, IonPage, IonSegment, IonSegmentButton, IonSkeletonText, IonText, IonTitle, IonToolbar, modalController, onIonViewDidLeave, onIonViewWillEnter,
} from "@ionic/vue";
import { translate } from "@common";
import { addOutline, businessOutline, linkOutline, peopleOutline, storefrontOutline } from "ionicons/icons";
import { activateSyncDomains, createSyncDomainOwner, deactivateSyncDomains } from "@/db/appDbSync";
import {
  NETSUITE_REVIEW_DEPARTMENTS_DOMAIN, NETSUITE_REVIEW_LOCATIONS_DOMAIN, NETSUITE_REVIEW_SHARING_DOMAIN, NETSUITE_SUBSIDIARIES_DOMAIN,
} from "@/config/appSyncConfig";
import {
  REFUSAL_REASONS, REVIEW_STATUS_COLORS, REVIEW_STATUS_LABELS, bySequence, reviewStatus, useNetSuiteSetupReview, useNetSuiteSetupReviewSave, useReviewText,
} from "@/composables/useNetSuiteSetupReview";
import SelectNetSuiteRecordModal from "@/components/netsuite-setup-review/SelectNetSuiteRecordModal.vue";
import router from "@/router";

const REVIEW_TABS = [
  { id: "subsidiaries", label: "Subsidiaries" },
  { id: "locations", label: "Locations" },
  { id: "departments", label: "Departments" },
  { id: "sharing", label: "Location sharing" },
];

const {
  subsidiaries, locations, departments, sharing, isSharingOff, departmentsWithUnknownId, facilitiesWithoutId, storeDepartments, departmentsOpenTo, isSharedNetSuiteId,
  subsidiarySections, locationSections, departmentSections, actionCounts, netSuiteLocationName, isNameDifferent,
} = useNetSuiteSetupReview();
const { describeChange, lastChangeLine, companyName, subsidiaryName } = useReviewText();
const { isSaving, save, saveFacilityLocation, saveFacilityDepartment } = useNetSuiteSetupReviewSave();

const route = useRoute();
const tab = ref("subsidiaries");
const focusedId = ref<string | undefined>();

function openTab(tabId: string) {
  tab.value = tabId;
  focusedId.value = undefined;
}
const openSubsidiarySections = ref<string[]>([]);
const openLocationSections = ref<string[]>([]);
const openDepartmentSections = ref<string[]>([]);

function toggleChoice(choices: string[], id: string) {
  const position = choices.indexOf(id);
  if (position >= 0) choices.splice(position, 1);
  else choices.push(id);
}

function openFacility(facilityId: string) {
  router.push({ path: `/facility-details/${facilityId}` });
}

function openOrganization(partyId: string) {
  router.push({ path: `/organization-details/${partyId}` });
}

const listsByTab: Record<string, any> = { subsidiaries, locations, departments, sharing };
const currentList = computed(() => listsByTab[tab.value]);

const focusedSubsidiaries = (rows: any[]) => (focusedId.value ? rows.filter((row) => row.subsidiaryId === focusedId.value) : rows);
const shownSubsidiariesDiffer = computed(() => focusedSubsidiaries(subsidiarySections.value.differs));
const shownSubsidiariesByHand = computed(() => focusedSubsidiaries(subsidiarySections.value.byHand));
const shownSubsidiariesUnused = computed(() => focusedSubsidiaries(subsidiarySections.value.unused));
const shownSubsidiariesMatching = computed(() => focusedSubsidiaries(subsidiarySections.value.matching));
const focusedFacilities = (rows: any[]) => (focusedId.value ? rows.filter((row) => row.externalId === focusedId.value) : rows);
const shownWrongCompany = computed(() => focusedFacilities(locationSections.value.differs));
const shownByHand = computed(() => focusedFacilities(locationSections.value.byHand));
const shownFacilitiesWithoutId = computed(() => (focusedId.value ? [] : facilitiesWithoutId.value));
const shownUnused = computed(() => (focusedId.value ? locationSections.value.unused.filter((location: any) => location.netSuiteLocationId === focusedId.value) : locationSections.value.unused));
const shownMatching = computed(() => focusedFacilities(locationSections.value.matching));
const focusedDepartments = (rows: any[]) => (focusedId.value ? rows.filter((row) => row.netSuiteDepartmentId === focusedId.value) : rows);
const shownDepartmentsDiffer = computed(() => focusedDepartments(departmentSections.value.differs));
const shownDepartmentsByHand = computed(() => focusedDepartments(departmentSections.value.byHand));
const shownDepartmentsUnused = computed(() => focusedDepartments(departmentSections.value.unused));
const shownDepartmentsMatching = computed(() => focusedDepartments(departmentSections.value.matching));

function subsidiaryMarks(subsidiary: any) {
  return [
    ...(subsidiary.isInactive === "Y" ? [translate("Inactive in NetSuite")] : []),
    ...(isNameDifferent(subsidiary.name, subsidiary.groupName) ? [translate("The OMS name is {name}", { name: subsidiary.groupName })] : []),
  ];
}

const selectedSubsidiaryIds = ref<string[]>([]);
const shownSubsidiaryIds = computed(() => shownSubsidiariesDiffer.value.map((subsidiary: any) => subsidiary.subsidiaryId));
const allSubsidiariesSelected = computed(() => shownSubsidiaryIds.value.length > 0
  && shownSubsidiaryIds.value.every((subsidiaryId: string) => selectedSubsidiaryIds.value.includes(subsidiaryId)));
const someSubsidiariesSelected = computed(() => shownSubsidiaryIds.value.some((subsidiaryId: string) => selectedSubsidiaryIds.value.includes(subsidiaryId)));

function selectAllSubsidiaries(isSelected: boolean) {
  selectedSubsidiaryIds.value = isSelected ? [...shownSubsidiaryIds.value] : [];
}

async function saveSelectedSubsidiaries() {
  const chosenSubsidiaries = shownSubsidiariesDiffer.value
    .filter((subsidiary: any) => selectedSubsidiaryIds.value.includes(subsidiary.subsidiaryId))
    .sort(bySequence);
  const isSaved = await save(chosenSubsidiaries.map((subsidiary: any) => ({
    url: "netsuite/subsidiaryOrganizations",
    data: { subsidiaryId: subsidiary.subsidiaryId },
    summary: translate("{company}: {changes}", {
      company: subsidiary.name,
      changes: subsidiary.changes.length ? subsidiary.changes.map(describeChange).join("; ") : translate(REFUSAL_REASONS.PARENT_NOT_SET_UP),
    }),
  })), translate("Companies updated"));
  if (isSaved) selectedSubsidiaryIds.value = [];
}

const selectedFacilityIds = ref<string[]>([]);
const shownWrongCompanyIds = computed(() => shownWrongCompany.value.map((facility: any) => facility.facilityId));
const allWrongCompanySelected = computed(() => shownWrongCompanyIds.value.length > 0
  && shownWrongCompanyIds.value.every((facilityId: string) => selectedFacilityIds.value.includes(facilityId)));
const someWrongCompanySelected = computed(() => shownWrongCompanyIds.value.some((facilityId: string) => selectedFacilityIds.value.includes(facilityId)));

function selectAllWrongCompany(isSelected: boolean) {
  selectedFacilityIds.value = isSelected ? [...shownWrongCompanyIds.value] : [];
}

async function saveSelectedFacilities() {
  const chosenFacilities = shownWrongCompany.value.filter((facility: any) => selectedFacilityIds.value.includes(facility.facilityId));
  const isSaved = await save(chosenFacilities.map((facility: any) => ({
    url: "netsuite/facilityLocations",
    data: { facilityId: facility.facilityId, netSuiteLocationId: facility.externalId },
    summary: translate("{facility}: {changes}", { facility: facility.facilityName ?? facility.facilityId, changes: facility.changes.map(describeChange).join("; ") }),
  })), translate("OMS company updated"));
  if (isSaved) selectedFacilityIds.value = [];
}

async function chooseNetSuiteLocation(facility: any) {
  const modal = await modalController.create({
    component: SelectNetSuiteRecordModal,
    componentProps: {
      title: "Select NetSuite location",
      facilityName: facility.facilityName ?? facility.facilityId,
      note: "NetSuite locations that no OMS location uses yet",
      searchPlaceholder: "Search NetSuite locations",
      emptyText: "No NetSuite locations found",
      records: locationSections.value.unused.map((location: any) => ({ netSuiteId: location.netSuiteLocationId, name: location.name })),
    },
  });
  modal.onDidDismiss().then(({ data }: any) => {
    if (data?.netSuiteId) void saveFacilityLocation(facility, data.netSuiteId);
  });
  await modal.present();
}

async function chooseNetSuiteDepartment(facility: any) {
  const modal = await modalController.create({
    component: SelectNetSuiteRecordModal,
    componentProps: {
      title: "Select NetSuite department",
      facilityName: facility.facilityName ?? facility.facilityId,
      note: "NetSuite departments open to the company of this OMS location",
      searchPlaceholder: "Search NetSuite departments",
      emptyText: "No NetSuite departments found",
      records: departmentsOpenTo(facility.ownerPartyId).map((department: any) => ({ netSuiteId: department.netSuiteDepartmentId, name: department.name })),
    },
  });
  modal.onDidDismiss().then(({ data }: any) => {
    if (data?.netSuiteId) void saveFacilityDepartment(facility, data.netSuiteId);
  });
  await modal.present();
}

function storeDepartmentLine(mapping?: { departmentExternalId?: string; departmentName?: string }) {
  return mapping?.departmentExternalId
    ? translate("Department {name} ({id})", { name: mapping.departmentName ?? "", id: mapping.departmentExternalId })
    : translate("No department");
}

const selectedDepartmentIds = ref<string[]>([]);
const shownDepartmentIds = computed(() => shownDepartmentsDiffer.value.map((department: any) => department.netSuiteDepartmentId));
const allDepartmentsSelected = computed(() => shownDepartmentIds.value.length > 0
  && shownDepartmentIds.value.every((departmentId: string) => selectedDepartmentIds.value.includes(departmentId)));
const someDepartmentsSelected = computed(() => shownDepartmentIds.value.some((departmentId: string) => selectedDepartmentIds.value.includes(departmentId)));

function selectAllDepartments(isSelected: boolean) {
  selectedDepartmentIds.value = isSelected ? [...shownDepartmentIds.value] : [];
}

async function saveSelectedDepartments() {
  const chosenDepartments = shownDepartmentsDiffer.value.filter((department: any) => selectedDepartmentIds.value.includes(department.netSuiteDepartmentId));
  const isSaved = await save(chosenDepartments.map((department: any) => ({
    url: "netsuite/departmentOrganizations",
    data: { netSuiteDepartmentId: department.netSuiteDepartmentId },
    summary: translate("{department}: {changes}", { department: department.name, changes: department.changes.map(describeChange).join("; ") }),
  })), translate("Departments updated"));
  if (isSaved) selectedDepartmentIds.value = [];
}

const sharingGroups = computed(() => {
  const groups = new Map<string, { originatingSubsidiaryId: string; originatingSubsidiaryName: string; relationships: any[] }>();
  sharing.rows.value.forEach((relationship: any) => {
    const group = groups.get(relationship.originatingSubsidiaryId)
      ?? { originatingSubsidiaryId: relationship.originatingSubsidiaryId, originatingSubsidiaryName: relationship.originatingSubsidiaryName, relationships: [] };
    group.relationships.push(relationship);
    groups.set(relationship.originatingSubsidiaryId, group);
  });
  return [...groups.values()]
    .map((group) => ({ ...group, relationships: [...group.relationships].sort((first, second) => String(first.inventorySubsidiaryName).localeCompare(String(second.inventorySubsidiaryName))) }))
    .sort((first, second) => String(first.originatingSubsidiaryName).localeCompare(String(second.originatingSubsidiaryName)));
});

function sharingLimit(kind: "Shipping" | "Returns", isAllowed: string, isAllLocations: string) {
  if (isAllowed !== "Y") return translate(`${kind} not allowed`);
  return isAllLocations === "Y" ? "" : translate(`${kind} at chosen locations only`);
}

function sharingLine(relationship: any) {
  if (relationship.isInactive === "Y") return translate("{company}: rule inactive", { company: relationship.inventorySubsidiaryName });
  const limits = [
    sharingLimit("Shipping", relationship.allowsFulfillment, relationship.allLocationsForFulfillment),
    sharingLimit("Returns", relationship.allowsCustomerReturn, relationship.allLocationsForCustomerReturn),
  ].filter(Boolean);
  return limits.length
    ? translate("{company}: {limits}", { company: relationship.inventorySubsidiaryName, limits: limits.join(", ") })
    : relationship.inventorySubsidiaryName;
}

const SYNC_OWNER = createSyncDomainOwner("netSuiteSetupReview");
const REVIEW_DOMAINS = [
  { name: NETSUITE_SUBSIDIARIES_DOMAIN },
  { name: NETSUITE_REVIEW_LOCATIONS_DOMAIN },
  { name: NETSUITE_REVIEW_DEPARTMENTS_DOMAIN },
  { name: NETSUITE_REVIEW_SHARING_DOMAIN },
];

onIonViewWillEnter(() => {
  const requestedTab = String(route.query.tab ?? "");
  if (REVIEW_TABS.some((reviewTab) => reviewTab.id === requestedTab)) tab.value = requestedTab;
  focusedId.value = route.query.id ? String(route.query.id) : undefined;
  openLocationSections.value = focusedId.value ? ["byHand", "unused", "matching"] : [];
  openDepartmentSections.value = focusedId.value ? ["byHand", "unused", "matching"] : [];
  openSubsidiarySections.value = focusedId.value ? ["byHand", "unused", "matching"] : [];
  void activateSyncDomains(REVIEW_DOMAINS, SYNC_OWNER);
});
onIonViewDidLeave(() => { void deactivateSyncDomains(SYNC_OWNER); });
</script>

<style scoped>

.location-row {
  --columns-desktop: 3;
  cursor: pointer;
}

.results-header {
  align-items: center;
  display: flex;
  gap: var(--spacer-sm);
}

.results-header-start {
  display: flex;
  min-width: 24px;
}

.id-row {
  --columns-desktop: 3;
}

.change-row {
  --columns-desktop: 2;
  cursor: pointer;
}

.row-changes {
  text-align: end;
}

.section-note {
  color: var(--ion-color-medium);
}
</style>
